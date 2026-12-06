// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkReactionAtomBalance,
  computeGaussianPlumeConcentration,
  computePipePressureDrop,
  parseGromacsGro,
  parseGromacsMdp,
  parseInChI,
  parseMdlRxn,
  parsePro2Input,
  parsePyomoIdaesModel,
  parseQuantumEspressoInput,
  parseReactionSmiles,
  parseThermoMl,
  parseVaspIncar,
  parseVaspPoscar,
  validateAtomisticSetup,
} from "../src/biochem/index.js";

describe("Chemical, Thermo, Cheminformatics, Atomistic & Safety Extended Formats", () => {
  it("parses ThermoML XML, Reaction SMILES, MDL RXN, InChI, and checks atom balance", () => {
    const tml = parseThermoMl(`
      <DataReport>
        <Compound><RegNum><nOrgNum>1</nOrgNum></RegNum><sCommonName>Ethanol</sCommonName><sFormulaMolec>C2H6O</sFormulaMolec><sStandardInChI>InChI=1S/C2H6O/c1-2-3/h3H,2H2,1H3</sStandardInChI></Compound>
        <PureOrMixtureData>
          <Property><Property-MethodID><PropertyGroup><VolumetricProp><ePropName>Mass density, kg/m3</ePropName></VolumetricProp></PropertyGroup><eMethodName>Vibrating tube</eMethodName></Property-MethodID></Property>
          <NumValues>
            <VariableValue><nVarNumber>1</nVarNumber><nVarValue>298.15</nVarValue></VariableValue>
            <VariableValue><nVarNumber>2</nVarNumber><nVarValue>101.325</nVarValue></VariableValue>
            <PropertyValue><nPropValue>785.1</nPropValue><nCombUncertAssessNum>0.2</nCombUncertAssessNum></PropertyValue>
          </NumValues>
        </PureOrMixtureData>
      </DataReport>
    `);
    assert.equal(tml.compounds[0]!.name, "Ethanol");
    assert.equal(tml.properties[0]!.dataPoints[0]!.value, 785.1);
    assert.equal(tml.properties[0]!.dataPoints[0]!.temperatureK, 298.15);

    const rxn = parseReactionSmiles("CCO.[O]>>CC=O.O");
    assert.deepEqual(rxn.reactants, ["CCO", "[O]"]);
    assert.deepEqual(rxn.products, ["CC=O", "O"]);

    const inchi = parseInChI("InChI=1S/C2H6O/c1-2-3/h3H,2H2,1H3");
    assert.equal(inchi.formula, "C2H6O");
    assert.equal(inchi.layers["c"], "1-2-3");

    const mdl = parseMdlRxn("$RXN\nEsterification\n\n\n  2  2\n$MOL\nA\n$MOL\nB\n$MOL\nC\n$MOL\nD\n");
    assert.equal(mdl.reactantCount, 2);
    assert.equal(mdl.molBlocks.length, 4);

    assert.equal(checkReactionAtomBalance(["C2H4", "H2O"], ["C2H6O"]).balanced, true);
    assert.equal(checkReactionAtomBalance(["C2H4", "H2O"], ["CH4"]).balanced, false);
  });

  it("parses PRO/II, Pyomo/IDAES, GROMACS, VASP, Quantum ESPRESSO, piping & dispersion", () => {
    const pro2 = parsePro2Input(`
      COMPID 1, METHANE / 2, ETHANE
      METHOD SYSTEM=PR
      STREAM PROP STREAM=FEED1
      FLASH UID=V101
    `);
    assert.ok(pro2.components.includes("METHANE"));
    assert.equal(pro2.thermoMethods[0], "PR");
    assert.equal(pro2.unitOps[0]!.kind, "FLASH");

    const pyomo = parsePyomoIdaesModel(`
      m.fs.flash = Flash()
      m.T = pyo.Var()
      m.P = pyo.Param()
      m.bal = pyo.Constraint()
      m.obj = pyo.Objective()
    `);
    assert.deepEqual(pyomo.variables, ["T"]);
    assert.deepEqual(pyomo.unitModels, ["flash"]);

    const mdp = parseGromacsMdp("integrator = md\ndt = 0.002 ; ps\nnsteps = 50000\n");
    const gro = parseGromacsGro(
      "Water box\n2\n    1SOL     OW    1   0.100   0.200   0.300\n    1SOL    HW1    2   0.195   0.200   0.300\n   3.000   3.000   3.000\n",
    );
    assert.equal(gro.atoms.length, 2);

    const poscar = parseVaspPoscar(
      "Si diamond\n1.0\n5.43 0 0\n0 5.43 0\n0 0 5.43\nSi\n2\nDirect\n0 0 0\n0.25 0.25 0.25\n",
    );
    const incar = parseVaspIncar("ENCUT = 520\nISMEAR = 0\nLREAL = .FALSE.\n");
    const atomVal = validateAtomisticSetup({ poscar, incar, mdp });
    assert.equal(atomVal.valid, true);
    assert.ok(Math.abs(atomVal.cellVolumeA3 - 5.43 ** 3) < 1e-6);

    const qe = parseQuantumEspressoInput(`
      &CONTROL
        calculation = 'scf'
      /
      &SYSTEM
        ibrav = 2, nat = 2, ntyp = 1, ecutwfc = 60.0
      /
    `);
    assert.equal(qe.atomCount, 2);
    assert.equal(qe.namelists["SYSTEM"]!["ecutwfc"], 60);

    const dp = computePipePressureDrop({
      lengthM: 100,
      diameterM: 0.1,
      velocityMS: 2.0,
      densityKgM3: 1000,
      viscosityPaS: 1e-3,
    });
    assert.ok(dp.reynolds > 1e5 && dp.pressureDropPa > 1000);

    const plume = computeGaussianPlumeConcentration({
      releaseRateKgS: 1.0,
      windSpeedMS: 4.0,
      downwindM: 500,
      stabilityClass: "D",
    });
    assert.ok(plume.concentrationKgM3 > 0);
  });
});
