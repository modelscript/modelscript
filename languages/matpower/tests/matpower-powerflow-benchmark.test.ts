// SPDX-License-Identifier: AGPL-3.0-or-later

import { solvePowerFlow } from "@modelscript/psse";
import assert from "node:assert/strict";
import test from "node:test";
import { matpowerToPsseRaw, parseMatpowerCase } from "../src/index.js";

const IEEE14_BENCHMARK = `function mpc = case14
mpc.version = '2';
mpc.baseMVA = 100.0;

mpc.bus = [
	1	3	0.0	0.0	0.0	0.0	1	1.06	0.0	0.0	1	1.06	0.94;
	2	2	21.7	12.7	0.0	0.0	1	1.045	-4.98	0.0	1	1.06	0.94;
	3	2	94.2	19.0	0.0	0.0	1	1.01	-12.72	0.0	1	1.06	0.94;
	4	1	47.8	-3.9	0.0	0.0	1	1.019	-10.33	0.0	1	1.06	0.94;
	5	1	7.6	1.6	0.0	0.0	1	1.02	-8.78	0.0	1	1.06	0.94;
	6	2	11.2	7.5	0.0	0.0	1	1.07	-14.22	0.0	1	1.06	0.94;
	7	1	0.0	0.0	0.0	0.0	1	1.062	-13.37	0.0	1	1.06	0.94;
	8	2	0.0	0.0	0.0	0.0	1	1.09	-13.36	0.0	1	1.06	0.94;
	9	1	29.5	16.6	0.0	19.0	1	1.056	-14.94	0.0	1	1.06	0.94;
	10	1	9.0	5.8	0.0	0.0	1	1.051	-15.1	0.0	1	1.06	0.94;
	11	1	3.5	1.8	0.0	0.0	1	1.057	-14.79	0.0	1	1.06	0.94;
	12	1	6.1	1.6	0.0	0.0	1	1.055	-15.07	0.0	1	1.06	0.94;
	13	1	13.5	5.8	0.0	0.0	1	1.05	-15.15	0.0	1	1.06	0.94;
	14	1	14.9	5.0	0.0	0.0	1	1.036	-16.04	0.0	1	1.06	0.94;
];

mpc.gen = [
	1	232.4	-16.9	10.0	0.0	1.06	100.0	1	332.4	0.0;
	2	40.0	42.4	50.0	-40.0	1.045	100.0	1	140.0	0.0;
	3	0.0	23.4	40.0	0.0	1.01	100.0	1	100.0	0.0;
	6	0.0	12.2	24.0	-6.0	1.07	100.0	1	100.0	0.0;
	8	0.0	17.4	24.0	-6.0	1.09	100.0	1	100.0	0.0;
];

mpc.branch = [
	1	2	0.01938	0.05917	0.0528	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	1	5	0.05403	0.22304	0.0492	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	2	3	0.04699	0.19797	0.0438	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	2	4	0.05811	0.17632	0.034	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	2	5	0.05695	0.17388	0.0346	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	3	4	0.06701	0.17103	0.0128	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	4	5	0.01335	0.04211	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	4	7	0.0	0.20912	0.0	9900.0	0.0	0.0	0.978	0.0	1	-360.0	360.0;
	4	9	0.0	0.55618	0.0	9900.0	0.0	0.0	0.969	0.0	1	-360.0	360.0;
	5	6	0.0	0.25202	0.0	9900.0	0.0	0.0	0.932	0.0	1	-360.0	360.0;
	6	11	0.09498	0.1989	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	6	12	0.12291	0.25581	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	6	13	0.06615	0.13027	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	7	8	0.0	0.17615	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	7	9	0.0	0.11001	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	9	10	0.03181	0.0845	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	9	14	0.12711	0.27038	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	10	11	0.08205	0.19207	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	12	13	0.22092	0.19988	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
	13	14	0.17093	0.34802	0.0	9900.0	0.0	0.0	0.0	0.0	1	-360.0	360.0;
];
`;

test("MATPOWER Solver Benchmark: IEEE 14-bus AC Newton-Raphson convergence & parity", () => {
  const mpc = parseMatpowerCase(IEEE14_BENCHMARK);
  const psseCase = matpowerToPsseRaw(mpc);
  const solution = solvePowerFlow(psseCase, {
    algorithm: "newton_raphson",
    tolerance: 1e-4,
    maxIterations: 20,
  });

  assert.ok(solution.converged, "AC power flow should converge");
  assert.ok(solution.iterations <= 6, `Should converge in <= 6 iterations (took ${solution.iterations})`);
  assert.ok(solution.maxMismatchPu <= 1e-4, `Residual mismatch should be within tolerance (${solution.maxMismatchPu})`);

  // Verify voltage setpoint at bus 1 (slack)
  const bus1 = solution.buses.find((b) => b.busNumber === 1);
  assert.ok(bus1);
  assert.ok(Math.abs(bus1.vm - 1.06) < 1e-3, `Bus 1 voltage magnitude should be 1.06 p.u. (got ${bus1.vm})`);
  assert.ok(Math.abs(bus1.va - 0.0) < 1e-3, `Bus 1 voltage angle should be 0.0 deg (got ${bus1.va})`);
});

const IEEE9_FLAT_START = `function mpc = case9
mpc.version = '2';
mpc.baseMVA = 100;

mpc.bus = [
	1	3	0	0	0	0	1	1	0	345	1	1.1	0.9;
	2	2	0	0	0	0	1	1	0	345	1	1.1	0.9;
	3	2	0	0	0	0	1	1	0	345	1	1.1	0.9;
	4	1	0	0	0	0	1	1	0	345	1	1.1	0.9;
	5	1	90	30	0	0	1	1	0	345	1	1.1	0.9;
	6	1	0	0	0	0	1	1	0	345	1	1.1	0.9;
	7	1	100	35	0	0	1	1	0	345	1	1.1	0.9;
	8	1	0	0	0	0	1	1	0	345	1	1.1	0.9;
	9	1	125	50	0	0	1	1	0	345	1	1.1	0.9;
];

mpc.gen = [
	1	72.3	27.03	300	-300	1.04	100	1	250	10;
	2	163	6.54	300	-300	1.025	100	1	300	10;
	3	85	-10.95	300	-300	1.025	100	1	270	10;
];

mpc.branch = [
	1	4	0	0.0576	0	250	250	250	0	0	1	-360	360;
	4	5	0.017	0.092	0.158	250	250	250	0	0	1	-360	360;
	5	6	0.039	0.17	0.358	150	150	150	0	0	1	-360	360;
	3	6	0	0.0586	0	300	300	300	0	0	1	-360	360;
	6	7	0.0119	0.1008	0.209	150	150	150	0	0	1	-360	360;
	7	8	0.0085	0.072	0.149	250	250	250	0	0	1	-360	360;
	8	2	0	0.0625	0	250	250	250	0	0	1	-360	360;
	8	9	0.032	0.161	0.306	250	250	250	0	0	1	-360	360;
	9	4	0.01	0.085	0.176	250	250	250	0	0	1	-360	360;
];
`;

test("MATPOWER Solver Benchmark: IEEE 9-bus synchronizes Slack/PV gen.vg setpoints onto BusRecord.vm", () => {
  const mpc = parseMatpowerCase(IEEE9_FLAT_START);
  const psseCase = matpowerToPsseRaw(mpc);

  assert.equal(psseCase.buses.get(1)?.vm, 1.04, "Slack bus 1 vm should match gen.vg = 1.04");
  assert.equal(psseCase.buses.get(2)?.vm, 1.025, "PV bus 2 vm should match gen.vg = 1.025");
  assert.equal(psseCase.buses.get(3)?.vm, 1.025, "PV bus 3 vm should match gen.vg = 1.025");
  assert.equal(psseCase.generators[0]?.vs, 1.04, "Slack generator vs should be 1.04");

  const solution = solvePowerFlow(psseCase, {
    algorithm: "newton_raphson",
    tolerance: 1e-8,
  });

  assert.ok(solution.converged, "IEEE 9-bus AC power flow should converge");
  assert.ok(solution.maxMismatchPu <= 1e-8, `Residual mismatch should be <= 1e-8 (got ${solution.maxMismatchPu})`);

  const expectedVm: Record<number, number> = {
    1: 1.04,
    2: 1.025,
    3: 1.025,
    4: 1.025788,
    5: 1.012654,
    6: 1.032353,
    7: 1.015883,
    8: 1.025769,
    9: 0.995631,
  };
  for (const [busNumStr, exp] of Object.entries(expectedVm)) {
    const busNum = Number(busNumStr);
    const bus = solution.buses.find((b) => b.busNumber === busNum);
    assert.ok(bus, `Bus ${busNum} should be present in solution`);
    assert.ok(Math.abs(bus.vm - exp) < 1e-4, `Bus ${busNum} voltage magnitude should be ~${exp} p.u. (got ${bus.vm})`);
  }
});

test("matpowerToPsseRaw: ignores inactive, zero-vg, or PQ-bus generators when syncing BusRecord.vm", () => {
  const mpc = parseMatpowerCase(IEEE9_FLAT_START);
  // Add an inactive gen on bus 1, a zero-vg gen on bus 2, and an active gen on PQ bus 4
  mpc.gen.push(
    { bus: 1, pg: 0, qg: 0, qmax: 100, qmin: -100, vg: 0.99, mbase: 100, status: 0, pmax: 100, pmin: 0 },
    { bus: 2, pg: 0, qg: 0, qmax: 100, qmin: -100, vg: 0.0, mbase: 100, status: 1, pmax: 100, pmin: 0 },
    { bus: 4, pg: 0, qg: 0, qmax: 100, qmin: -100, vg: 1.08, mbase: 100, status: 1, pmax: 100, pmin: 0 },
  );

  const psseCase = matpowerToPsseRaw(mpc);
  assert.equal(psseCase.buses.get(1)?.vm, 1.04, "Inactive generator must not overwrite bus 1 vm");
  assert.equal(psseCase.buses.get(2)?.vm, 1.025, "Zero-vg generator must not overwrite bus 2 vm");
  assert.equal(psseCase.buses.get(4)?.vm, 1.0, "Generator on PQ bus must not overwrite bus 4 vm");
});
