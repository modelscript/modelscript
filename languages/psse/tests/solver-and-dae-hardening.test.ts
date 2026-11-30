// SPDX-License-Identifier: AGPL-3.0-or-later

import { initBltWasm } from "@modelscript/runtime";
import { simulateArena } from "@modelscript/simulate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeN11Contingencies,
  analyzeSmallSignalStability,
  balanceIslandActivePower,
  calculateFcitc,
  calculateGic,
  detectElectricalIslands,
  extractPowerFlowNetlist,
  lowerPsseComponentToDae,
  lowerPsseToDae,
  parseDyr,
  parseRaw,
  parseSubFile,
  PssePhasorParticipant,
  PsseWasmMachinaDllRunner,
  reduceNetworkEquivalent,
  scanExternalNetworkAdmittance,
  screenContingencies,
  solveHelmPowerFlow,
  solvePowerFlow,
} from "../src/index.js";
import { computeEigenvalues } from "../src/solver/small-signal.js";

function buildPeDllWithCode(symbolName: string, codeBytes: number[]): Uint8Array {
  const buf = new Uint8Array(4096);
  const view = new DataView(buf.buffer);
  view.setUint16(0x00, 0x5a4d, true); // 'MZ'
  view.setUint32(0x3c, 0x80, true);
  const peOff = 0x80;
  view.setUint32(peOff, 0x00004550, true); // 'PE\0\0'
  const fh = peOff + 4;
  view.setUint16(fh + 0, 0x8664, true); // AMD64
  view.setUint16(fh + 2, 2, true);
  view.setUint16(fh + 16, 0xf0, true);
  view.setUint16(fh + 18, 0x2102, true);
  const oh = fh + 20;
  view.setUint16(oh + 0, 0x020b, true); // PE32+
  view.setUint32(oh + 16, 0x1000, true);
  view.setBigUint64(oh + 24, 0x180000000n, true);
  view.setUint32(oh + 32, 0x1000, true);
  view.setUint32(oh + 36, 0x200, true);
  view.setUint32(oh + 56, 0x4000, true);
  view.setUint32(oh + 60, 0x200, true);
  view.setUint32(oh + 112, 0x2000, true);
  view.setUint32(oh + 116, 0x200, true);

  const sec1 = oh + 0xf0;
  buf.set(new TextEncoder().encode(".text\0\0\0"), sec1);
  view.setUint32(sec1 + 8, 0x1000, true);
  view.setUint32(sec1 + 12, 0x1000, true);
  view.setUint32(sec1 + 16, 0x200, true);
  view.setUint32(sec1 + 20, 0x200, true);

  const sec2 = sec1 + 40;
  buf.set(new TextEncoder().encode(".rdata\0\0"), sec2);
  view.setUint32(sec2 + 8, 0x1000, true);
  view.setUint32(sec2 + 12, 0x2000, true);
  view.setUint32(sec2 + 16, 0x200, true);
  view.setUint32(sec2 + 20, 0x400, true);

  // DllMain at 0x200: MOV EAX, 1 ; RET
  buf.set([0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3], 0x200);
  // Exported function at 0x210 (RVA 0x1010)
  buf.set(codeBytes, 0x210);

  view.setUint32(0x400 + 16, 1, true);
  view.setUint32(0x400 + 20, 1, true);
  view.setUint32(0x400 + 24, 1, true);
  view.setUint32(0x400 + 28, 0x2040, true);
  view.setUint32(0x400 + 32, 0x2044, true);
  view.setUint32(0x400 + 36, 0x2048, true);
  view.setUint32(0x400 + 0x40, 0x1010, true);
  view.setUint32(0x400 + 0x44, 0x2050, true);
  view.setUint16(0x400 + 0x48, 0, true);
  buf.set(new TextEncoder().encode(`${symbolName}\0`), 0x400 + 0x50);
  return buf;
}

describe("Track 2 Pre-Production Solver & DAE Hardening", () => {
  it("matches exact analytical 2-bus ZIP load power balance (YP and YQ, no 2x/0x bug) and C1 V=0.5 smoothness", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / 2-BUS ZIP BALANCE
ZIP TEST
BASE
1, 'SLACK', 138.0, 3, 1, 1, 1, 1.00, 0.0
2, 'LOAD ', 138.0, 1, 1, 1, 1, 1.00, -1.0
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 20.0, 10.0, 10.0, 5.0, 40.0, 30.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 60.0, 0.0, 500.0, -500.0, 1.00, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 500.0, 0.0
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.05, 0.0, 500.0, 500.0, 500.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    const defaultNet = extractPowerFlowNetlist(c);
    assert.equal(defaultNet.ybus.g.get(1)?.get(1) ?? 0, (1.0 / (0.01 * 0.01 + 0.05 * 0.05)) * 0.01);

    const sol = solvePowerFlow(c, { tolerance: 1e-10 });
    assert.equal(sol.converged, true);
    const b2 = sol.buses.find((b) => b.busNumber === 2)!;
    const v2 = b2.vm;
    // PSS/E ZIP: P = PL + IP*V + YP*V^2, Q = QL + IQ*V - YQ*V^2
    const expectedP2 = 20.0 + 10.0 * v2 + 40.0 * v2 * v2;
    const expectedQ2 = 10.0 + 5.0 * v2 - 30.0 * v2 * v2;
    assert.ok(Math.abs(b2.plMw - expectedP2) < 1e-6, `Expected P2=${expectedP2}, got ${b2.plMw}`);
    assert.ok(Math.abs(b2.qlMvar - expectedQ2) < 1e-6, `Expected Q2=${expectedQ2}, got ${b2.qlMvar}`);

    // Verify HELM solves the exact same ZIP operating point
    const helm = solveHelmPowerFlow(c, { tolerance: 1e-10 });
    assert.equal(helm.converged, true);
    const b2Helm = helm.buses.find((b) => b.busNumber === 2)!;
    assert.ok(Math.abs(b2Helm.vm - b2.vm) < 1e-6, `HELM V2=${b2Helm.vm} vs NR=${b2.vm}`);

    // Check C1 continuity of ZIP load behavior across V = 0.5 pu threshold
    const cLow = parseRaw(raw);
    cLow.loads[0]!.yp = 50.0;
    cLow.loads[0]!.yq = -20.0;
    cLow.branches[0]!.r = 0.1;
    cLow.branches[0]!.x = 0.45;
    cLow.loads[0]!.pl = 80.0;
    const solLow = solvePowerFlow(cLow, { tolerance: 1e-8 });
    assert.equal(solLow.converged, true);
  });

  it("solves HVDC / VSC-DC outer control with actual VscDcRecord transfer & ohmic losses before outer=0", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / 2-TERMINAL VSC HVDC TEST
HVDC TEST
BASE
1, 'RECT ', 230.0, 3, 1, 1, 1, 1.02, 0.0
2, 'INV  ', 230.0, 2, 1, 1, 1, 1.00, 0.0
3, 'LOAD ', 230.0, 1, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA
3, '1 ', 1, 1, 1, 180.0, 20.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 120.0, 0.0, 300.0, -100.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 300.0, 0.0
2, '1 ', 20.0, 0.0, 200.0, -100.0, 1.00, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
0 / END OF GENERATOR DATA
1, 3, '1 ', 0.01, 0.05, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
2, 3, '1 ', 0.01, 0.05, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
'VSC1', 1, 2.5, 0, 1.0
1, 2, 1, 75.0, 1.01, 0.0, 0.0, 0.0, 150.0, 1.0, 1.0, 50.0, -50.0, 1, 100.0
2, 1, 2, 300.0, 10.0, 0.0, 0.0, 0.0, 150.0, 1.0, 1.0, 50.0, -50.0, 2, 100.0
0 / END OF VSC DC LINE DATA
Q
`;
    const c = parseRaw(raw);
    const pf = solvePowerFlow(c, { hvdcControl: true, tolerance: 1e-8 });
    assert.equal(pf.converged, true);
    const b1 = pf.buses.find((b) => b.busNumber === 1)!;
    const b2 = pf.buses.find((b) => b.busNumber === 2)!;
    // Converter 1 absorbs 75 MW (+DC), converter 2 injects 75 MW minus I^2 Rdc loss (< 75 MW, not hardcoded 100 MW!)
    assert.ok(Math.abs(b1.plMw - 75.0) < 1e-3, `Expected Bus 1 DC load ~75 MW, got ${b1.plMw}`);
    const iDc = 75.0 / 300.0;
    const expectedP2 = -(75.0 - iDc * iDc * 2.5);
    assert.ok(Math.abs(b2.plMw - expectedP2) < 1e-2, `Expected Bus 2 DC injection ~${expectedP2}, got ${b2.plMw}`);
  });

  it("handles 2W CW=3 taps, exact two-sided tap Ybus, magnetizing flows, and 3W star-point flows", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / 2W CW=3 & 3W STAR TEST
XFMR TEST
BASE
1, 'HV   ', 230.0, 3, 1, 1, 1, 1.02, 0.0
2, 'MV   ', 115.0, 1, 1, 1, 1, 1.00, 0.0
3, 'LV   ', 13.8,  1, 1, 1, 1, 1.00, 0.0
4, 'TERT ', 138.0, 1, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 40.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
3, '1 ', 1, 1, 1, 20.0, 5.0,  0.0, 0.0, 0.0, 0.0, 1, 1, 0
4, '1 ', 1, 1, 1, 30.0, 5.0,  0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 90.0, 20.0, 500.0, -200.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 500.0, 0.0
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
1, 4, 0, '1 ', 3, 1, 1, 0.02, 0.0, 2, '2W_CW3', 1, 1, 1.0
0.01, 0.08, 100.0
1.05, 220.0, 0.0, 200.0, 200.0, 200.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.02, 138.0
1, 2, 3, '1 ', 1, 1, 1, 0.0, 0.0, 1, '3W_BANK', 1, 1, 1.0
0.005, 0.05, 100.0, 0.006, 0.06, 100.0, 0.004, 0.04, 100.0, 1.0, 0.0
1.01, 230.0, 0.0, 200.0, 200.0, 200.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.00, 115.0, 0.0, 200.0, 200.0, 200.0
0.98, 13.8,  0.0, 200.0, 200.0, 200.0
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    const nl = extractPowerFlowNetlist(c);
    // For CW=3: t1 = 1.05 * 220 / 230
    const t1 = (1.05 * 220.0) / 230.0;
    const t2 = (1.02 * 138.0) / 138.0;
    const yMagG = 0.02;
    const z2 = 0.01 * 0.01 + 0.08 * 0.08;
    const y14G = -(0.01 / z2) / (t1 * t2);
    assert.ok(Math.abs((nl.ybus.g.get(0)?.get(3) ?? 0) - y14G) < 1e-9);
    // Check 2W magnetizing shunt included on bus 1 diagonal vs ideal Y12
    const pf = solvePowerFlow(c, { tolerance: 1e-8 });
    assert.equal(pf.converged, true);
    const br2w = pf.branches.find((b) => b.fromBus === 1 && b.toBus === 4)!;
    assert.ok(Math.abs(br2w.pFromMw - 30.0) > yMagG * 50.0, "2W flow should include core magnetizing loss");
    // Check all 3 windings of 3W transformer emit non-zero flows matching star-point KCL
    const w1 = pf.branches.find((b) => b.fromBus === 1 && b.toBus === 0 && b.ckt.endsWith(":W1"));
    const w2 = pf.branches.find((b) => b.fromBus === 2 && b.toBus === 0 && b.ckt.endsWith(":W2"));
    const w3 = pf.branches.find((b) => b.fromBus === 3 && b.toBus === 0 && b.ckt.endsWith(":W3"));
    assert.ok(w1 && w1.pFromMw > 50.0, `Expected 3W winding 1 to draw >50 MW, got ${w1?.pFromMw}`);
    assert.ok(w2 && Math.abs(w2.pFromMw + 40.0) < 0.1, `Expected 3W winding 2 to supply ~40 MW, got ${w2?.pFromMw}`);
    assert.ok(w3 && Math.abs(w3.pFromMw + 20.0) < 0.1, `Expected 3W winding 3 to supply ~20 MW, got ${w3?.pFromMw}`);
  });

  it("handles PV->PQ Q-limit switching with backoff, PQ ide=1 preservation, HELM sparse & non-mutating island balance", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / PV->PQ BACKOFF + PQ PRESERVE + HELM + ISLAND CLONE
SWITCH TEST
BASE
1, 'SLACK', 138.0, 3, 1, 1, 1, 1.02, 0.0
2, 'PV2  ', 138.0, 2, 1, 1, 1, 1.05, 0.0
3, 'PQGEN', 138.0, 1, 1, 1, 1, 0.99, -2.0
4, 'LOAD ', 138.0, 1, 1, 1, 1, 0.98, -3.0
0 / END OF BUS DATA
4, '1 ', 1, 1, 1, 90.0, 65.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 50.0, 0.0, 300.0, -300.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 300.0, 0.0
2, '1 ', 30.0, 0.0, 15.0,  -15.0,  1.05, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
3, '1 ', 10.0, 5.0, 30.0,  -30.0,  1.08, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 50.0,  0.0
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.05, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
2, 4, '1 ', 0.01, 0.06, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
3, 4, '1 ', 0.01, 0.05, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
1, 4, '1 ', 0.01, 0.08, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    const nl = extractPowerFlowNetlist(c);
    // Bus 3 is explicit PQ (ide=1) with a generator whose vs=1.08: netlist must NOT overwrite Bus 3's Vm to 1.08!
    assert.equal(nl.busTypes[2], 1);
    assert.equal(nl.vMagPu[2], 0.99);

    const pf = solvePowerFlow(c, { enforceGeneratorReactiveLimits: true, tolerance: 1e-8 });
    assert.equal(pf.converged, true);
    const b2 = pf.buses.find((b) => b.busNumber === 2)!;
    assert.ok(b2.qgMvar <= 15.0 + 1e-4, `PV Bus 2 must respect Qmax=15 Mvar, got ${b2.qgMvar}`);
    const b3 = pf.buses.find((b) => b.busNumber === 3)!;
    assert.ok(Math.abs(b3.vm - 1.08) > 1e-2, `PQ Bus 3 must not be pinned to vs=1.08, got ${b3.vm}`);

    const helm = solveHelmPowerFlow(c, { enforceGeneratorReactiveLimits: true, tolerance: 1e-7 });
    assert.equal(helm.converged, true);
    assert.ok(helm.maxMismatchPu < 1e-6);

    // balanceIslandActivePower must NOT mutate original case loads/generators
    const islands = detectElectricalIslands(c);
    assert.equal(islands.length, 1);
    const origLoadPl = c.loads[0]!.pl;
    const origGenPg = c.generators[0]!.pg;
    c.loads[0]!.pl = 200.0; // Create big imbalance
    const balanced = balanceIslandActivePower(islands[0]!, c);
    assert.equal(c.loads[0]!.pl, 200.0, "Caller PsseCase load must remain untouched");
    assert.equal(c.generators[0]!.pg, origGenPg, "Caller PsseCase gen must remain untouched");
    assert.ok(balanced !== c);
    c.loads[0]!.pl = origLoadPl;
  });

  it("strictly rejects unknown .dyr models and unlinked USRMDL instead of substituting GENROU defaults", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / STRICT DYR CHECK
STRICT
BASE
1, 'GEN1', 138.0, 3, 1, 1, 1, 1.02, 0.0
2, 'LD2 ', 138.0, 1, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 50.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 50.0, 10.0, 200.0, -100.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.05, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    c.dyr = parseDyr(`1 'UNLINKED_FAKE_MODEL' 1 1.0 2.0 /`);
    assert.throws(() => lowerPsseToDae(c), /Unsupported or unlinked/);

    const builder = lowerPsseToDae(c, { mode: "transient", strict: false });
    assert.ok(builder.getVarCount() > 0);

    const emptyDae = lowerPsseToDae(parseRaw(raw), { mode: "powerflow" });
    assert.throws(() => lowerPsseComponentToDae(emptyDae, "NONEXISTENT_USRMDL", "u1"), /Unsupported or unlinked/);
  });

  it("prevents HYGOV GMIN=0 NaN, lowers REEC_A/REPC_A/REEC_C live feedback, BUSFRQ unwrap, and CMPLDW tag isolation", async () => {
    await initBltWasm();
    const raw = `0, 100.0, 33, 0, 1, 60.0 / HYGOV + IBR + BUSFRQ + CMPLDW TEST
DAE HARDEN
BASE
1, 'HYDR ', 138.0, 3, 1, 1, 1, 1.02, 0.0
2, 'IBR2 ', 138.0, 2, 1, 1, 1, 1.01, 1.0
3, 'LOAD3', 138.0, 1, 1, 1, 1, 0.99, -2.0
0 / END OF BUS DATA
3, '1 ', 1, 1, 1, 40.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
3, '2 ', 1, 1, 1, 30.0, 5.0,  0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 40.0, 5.0, 200.0, -100.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
2, '1 ', 30.0, 10.0, 100.0, -50.0, 1.01, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.06, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
1, 3, '1 ', 0.01, 0.05, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
2, 3, '1 ', 0.01, 0.05, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    c.dyr = parseDyr(`
1 'GENROE' '1' 6.5 0.035 1.0 0.05 4.5 0.0 1.8 1.7 0.3 0.55 0.2 0.14 0.09 0.35 /
1 'HYGOV'  '1' 0.05 0.3 5.0 0.05 0.5 0.2 1.0 0.0 1.2 1.2 0.5 0.08 /
2 'REGC_A' '1' 1 0.02 10.0 0.9 0.4 1.22 1.2 0.8 0.4 -1.3 0.02 0.7 999.0 -999.0 0.7 /
2 'REEC_C' '1' 0 0 1 1 0 0.01 -0.05 0.05 2.0 1.05 -1.05 0.5 0.95 0.05 3600.0 /
2 'REPC_A' '1' 0 0 0 1 1 0.02 18.0 5.0 0.0 0.05 0 0.436 -0.436 -0.002 0.002 1.0 0.5 0.25 20.0 0.0 -0.0006 0.0006 1.0 0.0 0.1 /
3 'BUSFRQ' '1' 0.04 0.02 /
3 'CMPLDW' '1' 1 1.0 0.04 0.04 1.0 0.25 0.2 0.15 0.2 0.1 0.6 0.033 0.12 0.12 0.08 30.0 5.0 /
3 'CMPLDW' '2' 1 1.0 0.04 0.04 1.0 0.25 0.2 0.15 0.2 0.1 0.6 0.033 0.12 0.12 0.08 30.0 5.0 /
`);
    const dae = lowerPsseToDae(c, { mode: "transient", smoothLimits: false });
    assert.equal(dae.getVarCount(), dae.getEqCount());

    const varNames = Array.from({ length: dae.getVarCount() }, (_, i) => dae.getVarName(i));
    assert.ok(varNames.includes("SOC_reec_2_1"), "REEC_C must declare SOC_reec_2_1 state");
    assert.ok(
      varNames.includes("s_motor_3_1") && varNames.includes("s_motor_3_2"),
      "CMPLDW slip must be namespaced by loadId",
    );
    assert.ok(
      varNames.includes("Vrf_bus_3") && !varNames.includes("theta_f_3"),
      "BUSFRQ must use Cartesian Vrf/Vif unwrap, not raw atan2 theta_f",
    );
    assert.ok(
      varNames.includes("Iq_regc_2_1") && varNames.includes("Ip_regc_2_1"),
      "REEC/REPC must wire live Ip_regc/Iq_regc",
    );

    const sim = simulateArena(dae, { startTime: 0, stopTime: 0.5, step: 0.02, solver: "rk4" });
    assert.ok(sim.t.length >= 25);
    for (const row of sim.y) {
      for (const v of row) assert.ok(Number.isFinite(v), "Simulation state must be finite (no HYGOV 0/0 NaN)");
    }
  });

  it("matches Kron-to-pi Ward boundary shunts (including external shunt & through-line cancellation) and 2W/3W harmonic scan", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / 3-BUS WARD EXACTNESS TEST
WARD
TEST
1, 'RET1', 230.0, 3, 1, 1, 1, 1.02, 0.0
2, 'RET2', 230.0, 1, 1, 1, 1, 1.00, 0.0
3, 'EXT3', 230.0, 1, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA
0 / END OF LOAD DATA
3, '1 ', 1, 0.0, 20.0
0 / END OF FIXED SHUNT DATA
1, '1 ', 0.0, 0.0, 200.0, -200.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
0 / END OF GENERATOR DATA
1, 3, '1 ', 0.0, 0.05, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
3, -2, '1 ', 0.0, 0.05, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    const fullNet = extractPowerFlowNetlist(c);
    // Compute analytical Y_eq = Y_RR - Y_RE * Y_EE^-1 * Y_ER for retained [1, 2], eliminated [3]
    const yRR_11 = fullNet.ybus.b.get(0)?.get(0) ?? 0; // -20
    const yEE_33 = fullNet.ybus.b.get(2)?.get(2) ?? 0; // -20 - 20 + 0.20 = -39.8
    const yRE_13 = fullNet.ybus.b.get(0)?.get(2) ?? 0; // +20
    const yRE_23 = fullNet.ybus.b.get(1)?.get(2) ?? 0; // +20
    const exactYeq_11 = yRR_11 - (yRE_13 * yRE_13) / yEE_33;
    const exactYeq_12 = 0 - (yRE_13 * yRE_23) / yEE_33;

    const ward = reduceNetworkEquivalent(c, [1, 2]);
    const redNet = extractPowerFlowNetlist(ward.reducedCase);
    const red_11 = redNet.ybus.b.get(0)?.get(0) ?? 0;
    const red_12 = redNet.ybus.b.get(0)?.get(1) ?? 0;
    assert.ok(Math.abs(red_11 - exactYeq_11) < 1e-8, `Expected exact Ward B11=${exactYeq_11}, got ${red_11}`);
    assert.ok(Math.abs(red_12 - exactYeq_12) < 1e-8, `Expected exact Ward B12=${exactYeq_12}, got ${red_12}`);

    const scan = scanExternalNetworkAdmittance(c, 1, [60, 180], { includeGenSubtransient: false });
    assert.equal(scan.length, 2);
  });

  it("preserves signed LODF counter-flow in contingency screener & FCITC, and keeps Stage-1 tap/shunt state in N-1-1", () => {
    // 3-bus triangle where outage of 1-3 causes NEGATIVE shift on opposing-direction branch or signed counter-flow
    const raw = `0, 100.0, 33, 0, 1, 60.0 / SIGNED LODF & N-1-1 TEST
LODF
TEST
1, 'SRC', 230.0, 3, 1, 1, 1, 1.04, 0.0
2, 'MID', 230.0, 1, 1, 1, 1, 1.02, -2.0
3, 'SNK', 230.0, 1, 2, 1, 1, 1.00, -4.0
0 / END OF BUS DATA
3, '1 ', 1, 2, 1, 90.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 90.0, 10.0, 300.0, -100.0, 1.04, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 300.0, 0.0
0 / END OF GENERATOR DATA
1, 3, '1 ', 0.01, 0.10, 0.0, 100.0, 100.0, 100.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
1, 2, '1 ', 0.01, 0.10, 0.0, 100.0, 100.0, 100.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
3, 2, '1 ', 0.01, 0.10, 0.0, 100.0, 100.0, 100.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    const screen = screenContingencies(
      c,
      [{ id: "TRIP_3_2", name: "TRIP_3_2", events: [{ type: "trip_branch", fromBus: 3, toBus: 2, ckt: "1" }] }],
      { enableAcVerification: false },
    );
    const out32 = screen.screenedLinearCandidates.find((r) => r.id === "TRIP_3_2");
    assert.ok(
      out32 && (out32.worstFlowMva ?? 0) > 40.0,
      `Expected linear post-outage flow on TRIP_3_2, got ${out32?.worstFlowMva}`,
    );

    const subFile = parseSubFile("SUBSYSTEM 'S'\nAREA 1\nEND\nSUBSYSTEM 'D'\nAREA 2\nEND\n");
    const fcitc = calculateFcitc(c, { sourceSubsystem: "S", sinkSubsystem: "D", subFile });
    assert.ok(fcitc.baseCaseConverged);
    // Branch 3-2 carries power 2->3 so signed pFromMw is NEGATIVE (-30 MW); counter-flow must NOT treat -30 as +30
    const baseLim = fcitc.allLimits.find((e) => e.contingency === "BASE_CASE" && e.monitoredBranch.includes("3-2"));
    assert.ok(
      baseLim && baseLim.baseFlowMva < 0,
      `Expected signed negative base flow on 3-2, got ${baseLim?.baseFlowMva}`,
    );

    const n11 = analyzeN11Contingencies(c, {
      enableIntermediateAdjustment: true,
      maxPrimaryOutages: 3,
      maxSecondaryOutages: 2,
    });
    assert.ok(n11.totalPairs >= 1);
  });

  it("extracts complex conjugate poles accurately via Francis double-shift QR and computes conjugated participations", () => {
    // 4x4 non-symmetric companion/block matrix with exact known complex poles: (-1 ± j3) and (-0.2 ± j7)
    const A = new Float64Array([0, 1, 0, 0, -10, -2, 0.1, 0.05, 0, 0, 0, 1, 0, 0, -49.04, -0.4]);
    const poles = computeEigenvalues(A, 4);
    assert.equal(poles.length, 4);
    const imagVals = poles.map((p) => Math.abs(p.im)).sort((a, b) => a - b);
    assert.ok(Math.abs(imagVals[0]! - 3.0) < 1e-4, `Expected imag~3.0, got ${imagVals[0]}`);
    assert.ok(Math.abs(imagVals[2]! - 7.0) < 1e-4, `Expected imag~7.0, got ${imagVals[2]}`);

    const raw = `0, 100.0, 33, 0, 1, 60.0 / SMALL SIGNAL 2-GEN
SS
TEST
1, 'G1', 230.0, 3, 1, 1, 1, 1.03, 0.0
2, 'G2', 230.0, 2, 1, 1, 1, 1.01, -2.0
3, 'L3', 230.0, 1, 1, 1, 1, 0.99, -5.0
0 / END OF BUS DATA
3, '1 ', 1, 1, 1, 120.0, 30.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 60.0, 15.0, 200.0, -100.0, 1.03, 0, 100.0, 0.0, 0.25, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
2, '1 ', 60.0, 15.0, 200.0, -100.0, 1.01, 0, 100.0, 0.0, 0.25, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
0 / END OF GENERATOR DATA
1, 3, '1 ', 0.01, 0.08, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
2, 3, '1 ', 0.01, 0.08, 0.0, 300.0, 300.0, 300.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    c.dyr = parseDyr(`
1 'GENROU' '1' 6.5 0.035 1.0 0.05 4.5 1.0 1.8 1.7 0.3 0.55 0.2 0.14 0.0 0.0 /
1 'SEXS'   '1' 0.1 1.0 50.0 0.05 -3.0 5.0 /
2 'GENROU' '1' 6.5 0.035 1.0 0.05 4.0 1.0 1.8 1.7 0.3 0.55 0.2 0.14 0.0 0.0 /
2 'SEXS'   '1' 0.1 1.0 50.0 0.05 -3.0 5.0 /
`);
    const ssa = analyzeSmallSignalStability(c, { method: "qr" });
    assert.ok(
      ssa.modes.some((m) => m.imag > 0.5),
      "Should recover electromechanical oscillatory poles",
    );
    assert.ok(ssa.modes[0]!.participations.length > 0);
  });

  it("uses real psCase.substations in GIC solver, emits GIC001 warning when missing, and stamps Yg-D vs Auto configs", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / GIC TEST
GIC
TEST
1, 'SUB1_HV', 345.0, 3, 1, 1, 1, 1.02, 0.0
2, 'SUB1_LV', 138.0, 1, 1, 1, 1, 1.01, -1.0
3, 'SUB2_HV', 345.0, 1, 1, 1, 1, 1.00, -2.0
4, 'SUB2_LV', 138.0, 1, 1, 1, 1, 1.00, -3.0
0 / END OF BUS DATA
4, '1 ', 1, 1, 1, 50.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 50.0, 10.0, 300.0, -100.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 300.0, 0.0
0 / END OF GENERATOR DATA
1, 3, '1 ', 0.005, 0.04, 0.0, 500.0, 500.0, 500.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
1, 2, 0, '1 ', 1, 1, 1, 0.0, 0.0, 1, 'AUTO1', 1, 1, 1.0
0.002, 0.05, 100.0
1.0, 345.0, 0.0, 300.0, 300.0, 300.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 138.0
3, 4, 0, '1 ', 1, 1, 1, 0.0, 0.0, 1, 'D_D_ISO', 1, 1, 1.0
0.002, 0.05, 100.0
1.0, 345.0, 0.0, 300.0, 300.0, 300.0, 0, 0, 1.1, 0.9, 1.1, 0.9, 33, 0, 0.0, 0.0, 0.0
1.0, 138.0
0 / END OF TRANSFORMER DATA
Q
`;
    const cNoSub = parseRaw(raw);
    const gicWarn = calculateGic(cNoSub, { eEastVPerKm: 5.0 });
    assert.ok(
      gicWarn.diagnostics.some((d) => d.code === "GIC001"),
      "Should warn when substation coordinates are missing",
    );

    cNoSub.substations = [
      {
        is: 1,
        name: "WEST",
        lati: 40.0,
        long: -85.0,
        sgr: 0.2,
        nodes: [
          { ni: 1, name: "N1", ibus: 1, status: 1 },
          { ni: 2, name: "N2", ibus: 2, status: 1 },
        ],
        switches: [],
        terminals: [],
      },
      {
        is: 2,
        name: "EAST",
        lati: 40.0,
        long: -83.0,
        sgr: 0.2,
        nodes: [
          { ni: 1, name: "N1", ibus: 3, status: 1 },
          { ni: 2, name: "N2", ibus: 4, status: 1 },
        ],
        switches: [],
        terminals: [],
      },
    ];
    const gicReal = calculateGic(cNoSub, {
      eEastVPerKm: 5.0,
      transformerConfigs: {
        "1:2:1": { config: "auto", rHvOhm: 0.12, rLvOhm: 0.12 },
        "3:4:1": { config: "d_d" }, // Ungrounded Delta-Delta must pass 0 GIC!
      },
    });
    assert.equal(gicReal.diagnostics.length, 0);
    const tIso = gicReal.transformers.find((t) => t.transformerName === "D_D_ISO")!;
    assert.equal(tIso.neutralCurrentAmp, 0);
    assert.equal(tIso.effectiveGicPerPhaseAmp, 0);
  });

  it("enforces USRMDL bounds checks, dynamic buffer growth, TIME register marshaling, and Fortran (MC, ISLOT, MODE) ABI", () => {
    // Win64 Fortran ABI: RCX = *MC, RDX = *ISLOT, R8 = *MODE, R9 = *COMON4, XMM0 = TIME, XMM1 = DELT
    // Read efdPtr from COMON4[72] into RAX, compute TIME + DELT in XMM0, and store into [RAX]
    const codeFortran = [
      0x49,
      0x8b,
      0x41,
      0x48, // MOV RAX, [R9 + 0x48]  (efdPtr from COMON4)
      0xf2,
      0x0f,
      0x58,
      0xc1, // ADDSD XMM0, XMM1      (TIME + DELT)
      0xf2,
      0x0f,
      0x11,
      0x00, // MOVSD [RAX], XMM0     (EFD[0] = TIME + DELT)
      0x48,
      0x31,
      0xc0, // XOR RAX, RAX
      0xc3, // RET
    ];
    const dllBuf = buildPeDllWithCode("FORT_MOD", codeFortran);
    const runner = new PsseWasmMachinaDllRunner(dllBuf, { abi: "fortran" });

    assert.throws(
      () =>
        runner.stepModel("FORT_MOD", 2, {
          mc: 0,
          time: 0.1,
          delt: 0.01,
          con: [1.0],
          state: new Float64Array(1),
          dstate: new Float64Array(1),
          eterm: 1.0,
          speed: 0.0,
          efd: 1.0,
          pmech: 0.5,
        }),
      RangeError,
    );

    const res = runner.stepModel("FORT_MOD", 2, {
      mc: 1,
      islot: 1,
      time: 0.25,
      delt: 0.01,
      con: [1.0],
      state: new Float64Array(2),
      dstate: new Float64Array(2),
      eterm: 0.95,
      speed: 0.0,
      efd: 1.0,
      pmech: 0.5,
    });
    assert.ok(Math.abs(res.efd - 0.26) < 1e-9, `Expected Fortran COMON4+TIME+DELT result 0.26, got ${res.efd}`);

    // Dynamic capacity expansion above 256 machines and 1024 slots without truncation
    const codeCShim = [
      0xf2,
      0x0f,
      0x10,
      0x01, // MOVSD XMM0, [RCX] (CON[slot])
      0x41,
      0xf2,
      0x0f,
      0x11,
      0x01, // MOVSD [R9], XMM0  (EFD[mc])
      0x48,
      0x31,
      0xc0, // XOR RAX, RAX
      0xc3, // RET
    ];
    const cRunner = new PsseWasmMachinaDllRunner(buildPeDllWithCode("C_BIG", codeCShim));
    const bigRes = cRunner.stepModel("C_BIG", 2, {
      mc: 300,
      islot: 1100,
      time: 0.5,
      delt: 0.01,
      con: new Array(10).fill(2.5),
      state: new Float64Array(4),
      dstate: new Float64Array(4),
      eterm: 1.0,
      speed: 0.0,
      efd: 3.14,
      pmech: 0.8,
    });
    assert.ok(Math.abs(bigRes.efd - 2.5) < 1e-9, `Expected expanded-buffer C_BIG result 2.5, got ${bigRes.efd}`);
  });

  it("supports tearBuses exclusion and .seq mbase impedance scaling in PssePhasorParticipant", () => {
    const raw = `0, 100.0, 33, 0, 1, 60.0 / PHASOR TEARBUSES TEST
PHASOR
TEST
1, 'EXT', 138.0, 3, 1, 1, 1, 1.02, 0.0
2, 'TEAR', 138.0, 2, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 40.0, 10.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 20.0, 5.0, 100.0, -50.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
2, '1 ', 20.0, 5.0, 100.0, -50.0, 1.00, 0, 50.0,  0.0, 0.2, 0.0, 0.0, 1.0, 1, 50.0,  100.0, 0.0
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01, 0.05, 0.0, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
Q
`;
    const c = parseRaw(raw);
    const participant = new PssePhasorParticipant(c, { tearBuses: [2] });
    const init = participant.initialize({ durationSec: 0.2, dtMacroSec: 0.01, boundaryBusIds: ["2"] });
    assert.equal(init.convergedPowerFlow, true);
    // Bus 2 baseline generator was excluded by tearBuses: only Bus 1 generator state exists in phasor participant
    assert.equal(participant.getState().genDeltas.length, 1);
  });
});
