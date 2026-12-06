// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import test from "node:test";
import {
  GromacsErrorCode,
  executeGromacsAction,
  getGromacsDocumentSymbols,
  getGromacsHover,
  getGromacsWasmParser,
  getGromacsWasmPath,
  gromacsLanguage,
  lintGromacs,
  lowerGromacsToDae,
  parseGromacs,
  validateGromacs,
} from "../src/index.js";

const VALID_MDP_NPT = `; GROMACS Production NPT MD Parameters
integrator      = md
dt              = 0.002
nsteps          = 50000
constraints     = h-bonds
coulombtype     = PME
rcoulomb        = 1.0
rvdw            = 1.0
tcoupl          = V-rescale
tc-grps         = Protein Non-Protein
tau_t           = 0.1 0.1
ref_t           = 300 300
pcoupl          = Parrinello-Rahman
tau_p           = 2.0
ref_p           = 1.0
compressibility = 4.5e-5
`;

const VALID_TOPOLOGY = `; Topology for solvated peptide
#include "amber99sb-ildn.ff/forcefield.itp"

[ moleculetype ]
; Name            nrexcl
Peptide           3

[ atoms ]
; nr  type  resnr residue atom cgnr charge   mass
   1  N3    1     ALA     N    1    0.1414   14.01
   2  CT    1     ALA     CA   2    0.0962   12.01

[ system ]
Solvated Alanine Peptide

[ molecules ]
Peptide           1
SOL               500
`;

test("GROMACS Language & WASM Parser: exports grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(gromacsLanguage.name, "gromacs");
  assert.ok(gromacsLanguage.fileExtensions?.includes(".mdp"));
  assert.ok(gromacsLanguage.fileExtensions?.includes(".top"));

  const ruleNames = Object.keys(gromacsLanguage.rules ?? {});
  for (const required of [
    "IntegratorParam",
    "DtParam",
    "NstepsParam",
    "TcouplParam",
    "PcouplParam",
    "RefTParam",
    "RefPParam",
    "CoulombtypeParam",
    "MoleculetypeSection",
    "AtomsSection",
    "SystemSection",
  ]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getGromacsWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getGromacsWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");
  const mdpTree = parser.parse(VALID_MDP_NPT) as { rootNode?: unknown; delete?: () => void };
  assert.ok(mdpTree);
  assert.deepEqual(collectWasmSyntaxErrors(mdpTree.rootNode), []);
  mdpTree.delete?.();

  const topTree = parser.parse(VALID_TOPOLOGY) as { rootNode?: unknown; delete?: () => void };
  assert.ok(topTree);
  assert.deepEqual(collectWasmSyntaxErrors(topTree.rootNode), []);
  topTree.delete?.();
});

test("GROMACS Parser: parses .mdp parameters and .top sections cleanly", () => {
  const mdpDoc = parseGromacs(VALID_MDP_NPT, "md.mdp");
  assert.equal(mdpDoc.kind, "mdp");
  assert.equal(mdpDoc.integrator, "md");
  assert.equal(mdpDoc.dt, 0.002);
  assert.equal(mdpDoc.nsteps, 50000);
  assert.equal(mdpDoc.tcoupl, "V-rescale");
  assert.equal(mdpDoc.pcoupl, "Parrinello-Rahman");
  assert.equal(mdpDoc.coulombtype, "PME");
  assert.deepEqual(mdpDoc.tcGrps, ["Protein", "Non-Protein"]);
  assert.deepEqual(mdpDoc.refT, [300, 300]);
  assert.deepEqual(mdpDoc.refP, [1.0]);

  const topDoc = parseGromacs(VALID_TOPOLOGY, "topol.top");
  assert.equal(topDoc.kind, "top");
  assert.equal(topDoc.includes.length, 1);
  assert.equal(topDoc.includes[0]?.path, "amber99sb-ildn.ff/forcefield.itp");
  assert.equal(topDoc.moleculetypes.length, 1);
  assert.equal(topDoc.moleculetypes[0]?.name, "Peptide");
  assert.equal(topDoc.moleculetypes[0]?.nrexcl, 3);
  assert.equal(topDoc.atoms.length, 2);
  assert.equal(topDoc.atoms[0]?.atom, "N");
  assert.equal(topDoc.atoms[1]?.mass, 12.01);
  assert.equal(topDoc.systemName, "Solvated Alanine Peptide");
  assert.equal(topDoc.molecules.length, 2);
});

test("GROMACS Linter: valid MDP and TOP produce zero diagnostics", () => {
  assert.equal(lintGromacs(parseGromacs(VALID_MDP_NPT)).length, 0);
  assert.equal(lintGromacs(parseGromacs(VALID_TOPOLOGY)).length, 0);
});

test("GROMACS Linter: detects excessive dt, zero/negative nsteps, and missing thermostat/barostat params", () => {
  const flawedMdp = `integrator = md
dt         = 0.01
nsteps     = 0
tcoupl     = V-rescale
pcoupl     = Parrinello-Rahman
`;
  const diags = lintGromacs(parseGromacs(flawedMdp));
  assert.ok(diags.some((d) => d.code === GromacsErrorCode.EXCESSIVE_TIMESTEP.code));
  assert.ok(diags.some((d) => d.code === GromacsErrorCode.NON_POSITIVE_NSTEPS.code));
  assert.ok(diags.some((d) => d.code === GromacsErrorCode.MISSING_THERMOSTAT_PARAMS.code));
  assert.ok(diags.some((d) => d.code === GromacsErrorCode.MISSING_BAROSTAT_PARAMS.code));

  const negDoc = parseGromacs(`integrator = md
dt = -0.002
nsteps = -100
`);
  const negDiags = lintGromacs(negDoc);
  assert.ok(negDiags.some((d) => d.code === GromacsErrorCode.NON_POSITIVE_TIMESTEP.code));
  assert.ok(negDiags.some((d) => d.code === GromacsErrorCode.NON_POSITIVE_NSTEPS.code));
});

test("GROMACS DAE Lowering: lowers T, P, E_kin, E_pot, E_total into structurally square DAEBuilder", () => {
  const doc = parseGromacs(VALID_MDP_NPT);
  const dae = lowerGromacsToDae(doc, { modelName: "ProteinNPT" });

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

test("GROMACS LSP: validateGromacs, getGromacsDocumentSymbols, getGromacsHover, and executeGromacsAction", async () => {
  assert.equal(validateGromacs(VALID_MDP_NPT).length, 0);

  const symbols = getGromacsDocumentSymbols(VALID_MDP_NPT);
  assert.equal(symbols.length, 1);
  assert.ok(symbols[0]?.children?.some((c) => c.name === "integrator"));
  assert.ok(symbols[0]?.children?.some((c) => c.name === "tcoupl"));

  const lines = VALID_MDP_NPT.split("\n");
  const dtLine = lines.findIndex((l) => l.startsWith("dt"));
  assert.ok(dtLine >= 0);
  const hoverDt = getGromacsHover(VALID_MDP_NPT, { line: dtLine, character: 1 });
  assert.ok(hoverDt);
  assert.ok(hoverDt.contents.value.includes("0.002"));

  const actionRes = (await executeGromacsAction("gromacs_to_dae", VALID_MDP_NPT)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
