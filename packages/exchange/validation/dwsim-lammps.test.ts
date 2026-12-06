// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dexpiToDwsimFlowsheet,
  dwsimToDexpiPlant,
  packDwsimArchive,
  parseDexpiPid,
  parseDwsimXml,
  parseLammpsData,
  parseLammpsInput,
  runLammpsLjStep,
  serializeDwsimXml,
  serializeLammpsData,
  serializeLammpsInput,
  solveDwsimFlowsheet,
  unpackDwsimArchive,
  validateLammpsSimulation,
} from "../src/biochem/index.js";

describe("Chemical & Molecular Exchange: DWSIM, DEXPI Bridge & LAMMPS", () => {
  it("parses, archives (.dwxmz), and solves a DWSIM Mixer -> Heater -> PR Flash Vessel flowsheet", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <DWSIM_Simulation_Data>
      <Settings SimulationName="PropanePentaneSeparator">
        <PropertyPackages><PropertyPackage ComponentName="Peng-Robinson" /></PropertyPackages>
      </Settings>
      <Compounds>
        <Compound Name="Propane" Molar_Weight="44.1" Critical_Temperature="369.83" Critical_Pressure="4248000" Acentric_Factor="0.152" Cp="73.6" />
        <Compound Name="n-Pentane" Molar_Weight="72.15" Critical_Temperature="469.7" Critical_Pressure="3370000" Acentric_Factor="0.252" Cp="120.2" />
      </Compounds>
      <SimulationObjects>
        <SimulationObject Name="S1" Tag="Feed1" Type="MaterialStream" Temperature="300" Pressure="500000" MolarFlow="50">
          <Outlet ID="MIX1" />
          <Component Name="Propane" MoleFraction="0.8" />
          <Component Name="n-Pentane" MoleFraction="0.2" />
        </SimulationObject>
        <SimulationObject Name="S2" Tag="Feed2" Type="MaterialStream" Temperature="320" Pressure="500000" MolarFlow="50">
          <Outlet ID="MIX1" />
          <Component Name="Propane" MoleFraction="0.2" />
          <Component Name="n-Pentane" MoleFraction="0.8" />
        </SimulationObject>
        <SimulationObject Name="MIX1" Tag="FeedMixer" Type="Mixer">
          <Inlet ID="S1" /><Inlet ID="S2" /><Outlet ID="S3" />
        </SimulationObject>
        <SimulationObject Name="S3" Tag="MixedFeed" Type="MaterialStream" Temperature="310" Pressure="500000" MolarFlow="100">
          <Inlet ID="MIX1" /><Outlet ID="H1" />
        </SimulationObject>
        <SimulationObject Name="H1" Tag="Preheater" Type="Heater">
          <Inlet ID="S3" /><Outlet ID="S4" />
          <Param Name="OutletTemperatureK" Value="335" />
        </SimulationObject>
        <SimulationObject Name="S4" Tag="HotFeed" Type="MaterialStream" Temperature="335" Pressure="500000" MolarFlow="100">
          <Inlet ID="H1" /><Outlet ID="V1" />
        </SimulationObject>
        <SimulationObject Name="V1" Tag="FlashDrum" Type="Vessel">
          <Inlet ID="S4" /><Outlet ID="VAP" /><Outlet ID="LIQ" />
        </SimulationObject>
        <SimulationObject Name="VAP" Tag="OverheadVapor" Type="MaterialStream" Temperature="335" Pressure="500000" MolarFlow="0">
          <Inlet ID="V1" />
        </SimulationObject>
        <SimulationObject Name="LIQ" Tag="BottomsLiquid" Type="MaterialStream" Temperature="335" Pressure="500000" MolarFlow="0">
          <Inlet ID="V1" />
        </SimulationObject>
      </SimulationObjects>
    </DWSIM_Simulation_Data>`;

    const flowsheet = parseDwsimXml(xml);
    const dwxmz = packDwsimArchive(flowsheet);
    const unpacked = unpackDwsimArchive(dwxmz);
    assert.equal(unpacked.name, "PropanePentaneSeparator");
    assert.equal(unpacked.objects.length, 9);

    const solved = solveDwsimFlowsheet(unpacked);
    assert.equal(solved.converged, true);
    // S3 molar flow = 100 mol/s, 50/50 Propane/n-Pentane
    assert.ok(Math.abs(solved.streams["S3"]!.molarFlowMolS - 100) < 1e-6);
    assert.ok(Math.abs(solved.streams["S3"]!.moleFractions["Propane"]! - 0.5) < 1e-6);
    // Flash drum at 335 K, 5 bar splits 50/50 propane/n-pentane into two phases
    const vapFlow = solved.streams["VAP"]!.molarFlowMolS;
    const liqFlow = solved.streams["LIQ"]!.molarFlowMolS;
    assert.ok(vapFlow > 1 && liqFlow > 1);
    assert.ok(Math.abs(vapFlow + liqFlow - 100) < 1e-6);
    assert.ok(solved.streams["VAP"]!.moleFractions["Propane"]! > solved.streams["LIQ"]!.moleFractions["Propane"]!);

    const reserialized = parseDwsimXml(serializeDwsimXml(unpacked));
    assert.equal(reserialized.compounds.length, 2);
  });

  it("bridges DEXPI P&ID <-> DWSIM flowsheet bidirectionally", () => {
    const dexpiXml = `<?xml version="1.0" encoding="UTF-8"?>
    <PlantModel>
      <PlantInformation SchemaVersion="4.0.1" OriginatingSystem="ModelScript" />
      <Equipment ID="P101" TagName="P-101" ComponentClass="CentrifugalPump" />
      <Equipment ID="E101" TagName="E-101" ComponentClass="ShellAndTubeHeatExchanger" />
      <PipingNetworkSystem ID="SYS1">
        <PipingNetworkSegment ID="LINE1" TagName="100-P-01">
          <Connection FromID="P101" ToID="E101" />
        </PipingNetworkSegment>
      </PipingNetworkSystem>
    </PlantModel>`;

    const pid = parseDexpiPid(dexpiXml);
    const fs = dexpiToDwsimFlowsheet(pid);
    assert.ok(fs.objects.some((o) => o.id === "P101" && o.type === "Pump"));
    assert.ok(fs.objects.some((o) => o.id === "E101" && o.type === "HeatExchanger"));
    assert.ok(fs.objects.some((o) => o.id === "100-P-01" && o.type === "MaterialStream"));

    const roundtripPid = dwsimToDexpiPlant(fs);
    assert.equal(roundtripPid.equipment.length, 2);
    assert.equal(roundtripPid.pipingNetworkSegments.length, 1);
    assert.equal(roundtripPid.pipingNetworkSegments[0]!.fromId, "P101");
    assert.equal(roundtripPid.pipingNetworkSegments[0]!.toId, "E101");
  });

  it("parses/validates LAMMPS scripts & data files and conserves energy in LJ velocity-Verlet", () => {
    const inputText = `
      units lj
      atom_style atomic
      dimension 3
      boundary p p p
      read_data argon.data
      pair_style lj/cut 2.5
      pair_coeff 1 1 1.0 1.0 2.5
      mass 1 1.0
      timestep 0.005
      run 50
    `;
    const dataText = `LJ Argon dimer
2 atoms
1 atom types
0.0 10.0 xlo xhi
0.0 10.0 ylo yhi
0.0 10.0 zlo zhi

Masses

1 1.0

Atoms # atomic

1 1 2.0 5.0 5.0
2 1 3.3 5.0 5.0

Velocities

1 0.1 0.0 0.0
2 -0.1 0.0 0.0
`;

    const input = parseLammpsInput(inputText);
    const data = parseLammpsData(dataText);
    assert.equal(input.units, "lj");
    assert.equal(data.atoms.length, 2);

    const val = validateLammpsSimulation(input, data);
    assert.equal(val.valid, true);
    assert.ok(Math.abs(val.boxVolume - 1000) < 1e-9);
    assert.ok(Math.abs(val.massDensity - 0.002) < 1e-9);

    // Roundtrip serialization
    const rtInput = parseLammpsInput(serializeLammpsInput(input));
    const rtData = parseLammpsData(serializeLammpsData(data));
    assert.equal(rtInput.timestep, 0.005);
    assert.equal(rtData.atoms[1]!.vx, -0.1);

    // NVE energy conservation check
    const traj = runLammpsLjStep(data, { epsilon: 1.0, sigma: 1.0, cutoff: 2.5, dt: 0.002, steps: 200 });
    assert.equal(traj.steps, 200);
    assert.ok(traj.maxRelativeEnergyDrift < 1e-3, `Energy drift too large: ${traj.maxRelativeEnergyDrift}`);
  });
});
