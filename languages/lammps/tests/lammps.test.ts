// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  LammpsErrorCode,
  executeLammpsAction,
  getLammpsDocumentSymbols,
  getLammpsHover,
  getLammpsWasmParser,
  getLammpsWasmPath,
  lammpsLanguage,
  lintLammps,
  lowerLammpsToDae,
  parseLammps,
  validateLammps,
} from "../src/index.js";

const VALID_LAMMPS_NVT = `# Lennard-Jones Fluid NVT Simulation
units           lj
atom_style      atomic
boundary        p p p

lattice         fcc 0.8442
region          box block 0 10 0 10 0 10
create_box      1 box
create_atoms    1 box
mass            1 1.0

velocity        all create 1.44 87287 loop geom

pair_style      lj/cut 2.5
pair_coeff      1 1 1.0 1.0 2.5

fix             1 all nvt temp 1.44 1.44 0.5
timestep        0.005
thermo          100
thermo_style    custom step temp press ke pe etotal
run             1000
`;

test("LAMMPS Language & WASM Parser: exports grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(lammpsLanguage.name, "lammps");
  assert.ok(lammpsLanguage.fileExtensions?.includes(".in"));
  assert.ok(lammpsLanguage.fileExtensions?.includes(".lmp"));

  const ruleNames = Object.keys(lammpsLanguage.rules ?? {});
  for (const required of [
    "UnitsCommand",
    "AtomStyleCommand",
    "PairStyleCommand",
    "PairCoeffCommand",
    "FixCommand",
    "TimestepCommand",
    "RunCommand",
    "ThermoCommand",
  ]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getLammpsWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getLammpsWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");
});

test("LAMMPS Parser: parses units, atom_style, pair_style, pair_coeff, fix, timestep, thermo, and run", () => {
  const doc = parseLammps(VALID_LAMMPS_NVT, "lj_melt.in");

  assert.equal(doc.units, "lj");
  assert.equal(doc.unitsExplicit, true);
  assert.equal(doc.atomStyle, "atomic");
  assert.deepEqual(doc.boundary, ["p", "p", "p"]);
  assert.equal(doc.initialTemperature, 1.44);
  assert.equal(doc.masses.get(1)?.value, 1.0);

  assert.ok(doc.pairStyle);
  assert.equal(doc.pairStyle.style, "lj/cut");
  assert.equal(doc.pairStyle.cutoff, 2.5);

  assert.equal(doc.pairCoeffs.length, 1);
  assert.equal(doc.pairCoeffs[0]?.typeI, "1");
  assert.equal(doc.pairCoeffs[0]?.typeJ, "1");
  assert.equal(doc.pairCoeffs[0]?.epsilon, 1.0);
  assert.equal(doc.pairCoeffs[0]?.sigma, 1.0);
  assert.equal(doc.pairCoeffs[0]?.cutoff, 2.5);

  assert.equal(doc.fixes.length, 1);
  assert.equal(doc.fixes[0]?.id, "1");
  assert.equal(doc.fixes[0]?.group, "all");
  assert.equal(doc.fixes[0]?.style, "nvt");
  assert.equal(doc.fixes[0]?.targetTemp, 1.44);
  assert.equal(doc.fixes[0]?.tempDamp, 0.5);

  assert.equal(doc.timestep?.value, 0.005);
  assert.equal(doc.thermo?.every, 100);
  assert.equal(doc.runs.length, 1);
  assert.equal(doc.runs[0]?.steps, 1000);
});

test("LAMMPS Linter: valid MD script produces zero diagnostics", () => {
  const doc = parseLammps(VALID_LAMMPS_NVT);
  const diags = lintLammps(doc);
  assert.equal(diags.length, 0);
});

test("LAMMPS Linter: detects missing pair_coeff, missing time integrator, and excessive timestep", () => {
  const flawedScript = `units real
atom_style full
pair_style lj/cut/coul/long 10.0
fix 2 all temp/berendsen 300.0 300.0 100.0
timestep 12.0
thermo 50
run 5000
`;

  const doc = parseLammps(flawedScript);
  const diags = lintLammps(doc);

  assert.ok(
    diags.some((d) => d.code === LammpsErrorCode.MISSING_PAIR_COEFF.code),
    "Expected MISSING_PAIR_COEFF when pair_style has no pair_coeff",
  );
  assert.ok(
    diags.some((d) => d.code === LammpsErrorCode.MISSING_TIME_INTEGRATOR.code),
    "Expected MISSING_TIME_INTEGRATOR when run executes without fix nve/nvt/npt",
  );
  assert.ok(
    diags.some((d) => d.code === LammpsErrorCode.EXCESSIVE_TIMESTEP.code && d.message.includes("12")),
    "Expected EXCESSIVE_TIMESTEP for dt=12.0 fs in real units",
  );

  const negativeDtDoc = parseLammps(`units lj
atom_style atomic
pair_style lj/cut 2.5
pair_coeff 1 1 -1.0 0.0
fix 1 all nve
timestep -0.005
run 100
`);
  const negDiags = lintLammps(negativeDtDoc);
  assert.ok(negDiags.some((d) => d.code === LammpsErrorCode.NON_POSITIVE_TIMESTEP.code));
  assert.ok(negDiags.some((d) => d.code === LammpsErrorCode.NEGATIVE_PAIR_COEFF.code));
});

test("LAMMPS DAE Lowering: lowers ensemble T, P, E_kin, E_pot, E_total into structurally square DAEBuilder", () => {
  const nptScript = `units metal
atom_style atomic
pair_style eam/alloy
pair_coeff * * 0.4 2.5 5.3
velocity all create 300.0 42
fix 1 all npt temp 350.0 350.0 0.1 iso 1.0 1.0 1.0
timestep 0.001
thermo 100
run 1000
`;
  const doc = parseLammps(nptScript);
  const dae = lowerLammpsToDae(doc, { modelName: "CuMeltNPT" });

  assert.ok(dae.variables().length >= 16);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");

  assert.notEqual(dae.lookupVariable("T"), -1);
  assert.notEqual(dae.lookupVariable("P"), -1);
  assert.notEqual(dae.lookupVariable("E_kin"), -1);
  assert.notEqual(dae.lookupVariable("E_pot"), -1);
  assert.notEqual(dae.lookupVariable("E_total"), -1);
  assert.notEqual(dae.lookupVariable("T_target"), -1);
  assert.notEqual(dae.lookupVariable("P_target"), -1);
  assert.notEqual(dae.lookupVariable("dt"), -1);
});

test("LAMMPS LSP: validateLammps, getLammpsDocumentSymbols, getLammpsHover, and executeLammpsAction", async () => {
  assert.equal(validateLammps(VALID_LAMMPS_NVT).length, 0);

  const symbols = getLammpsDocumentSymbols(VALID_LAMMPS_NVT);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.ok(root.children && root.children.length >= 7);
  assert.ok(root.children.some((c) => c.name === "units lj"));
  assert.ok(root.children.some((c) => c.name === "fix 1"));
  assert.ok(root.children.some((c) => c.name === "run 1000"));

  const lines = VALID_LAMMPS_NVT.split("\n");
  const fixLine = lines.findIndex((l) => l.startsWith("fix"));
  assert.ok(fixLine >= 0);
  const hoverFix = getLammpsHover(VALID_LAMMPS_NVT, { line: fixLine, character: 2 });
  assert.ok(hoverFix);
  assert.ok(hoverFix.contents.value.includes("LAMMPS Fix: **1**"));
  assert.ok(hoverFix.contents.value.includes("nvt"));

  const tsLine = lines.findIndex((l) => l.startsWith("timestep"));
  assert.ok(tsLine >= 0);
  const hoverTs = getLammpsHover(VALID_LAMMPS_NVT, { line: tsLine, character: 2 });
  assert.ok(hoverTs);
  assert.ok(hoverTs.contents.value.includes("0.005"));

  const actionRes = (await executeLammpsAction("lammps_to_dae", VALID_LAMMPS_NVT)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
