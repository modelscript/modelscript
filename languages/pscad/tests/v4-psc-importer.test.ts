// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractEmtNetlist } from "../src/netlist/emt-netlist.js";
import { parsePscx } from "../src/parser/pscx-parser.js";
import { convertV4PscToPscxXml, isPscadV4Text, parsePscadV4 } from "../src/parser/v4-psc-importer.js";
import { EmtSolver } from "../src/solver/emt-solver.js";

describe("Legacy PSCAD V4 (.psc / .psl) Importer", () => {
  it("detects PSCAD V4 text format accurately and rejects XML or empty input", () => {
    assert.equal(isPscadV4Text(""), false);
    assert.equal(isPscadV4Text("   \n\t  "), false);
    assert.equal(
      isPscadV4Text('<?xml version="1.0"?><project name="Test" version="5.0"><definitions/></project>'),
      false,
    );
    assert.equal(isPscadV4Text('<project name="InlineXml" version="5.0"></project>'), false);

    assert.equal(isPscadV4Text("PSCAD 4.2\nDATA-FORMAT: 4.2\nSETTINGS:\n  time_step: 50"), true);
    assert.equal(isPscadV4Text("! Legacy library\nSECTION: Definitions\nDEFINITION: CustomGain\n"), true);
    assert.equal(isPscadV4Text("SCHEMATIC: Main\n  UserCmp: master:resistor id=R1 x=100 y=100"), true);
    assert.equal(isPscadV4Text("SETTINGS:\n  time_duration = 0.2\n  f = 60"), true);
  });

  it("parses a realistic V4 .psc case (source -> RLC -> breaker -> fixed_load + buses + wires) and runs EmtSolver", () => {
    const v4Psc = `
! PSCAD V4 Case File
PSCAD 4.2.1
DATA-FORMAT: 4.2
PROJECT: RadialFeederV4
TYPE: CASE

SETTINGS:
  time_duration: 0.06
  time_step: 50.0
  plot_step: 100.0
  Frequency: 60.0
  StartType: 0
  enable_cda: 1

GLOBAL-SUBSTITUTIONS:
  R_FEEDER = 1.5
  L_FEEDER = 0.01

DEFINITION: Main
  SCHEMATIC:
    ! 138 kV 3-phase source at (80, 150) -> port out at (100, 150)
    UserCmp: master:source_3p id=S1 x=80 y=150 orient=0
      PARAM: Name = GridSource
      PARAM: V = 138.0
      PARAM: MVA = 200.0
      PARAM: R = 0.5
      PARAM: L = 0.005

    ! Sending Bus1 from (110, 150) to (190, 150)
    Bus: Bus1 id=B1 x=110 y=150 length=80 vbase=138.0 phases=3

    ! Feeder RLC branch at (220, 150) -> p1 at (202, 150), p2 at (238, 150)
    Component: master:rlc id=Z1 x=220 y=150 orient=0
      PARAM: Name = FeederRLC
      PARAM: R = $(R_FEEDER)
      PARAM: L = $(L_FEEDER)
      PARAM: C = 0

    ! Circuit breaker at (280, 150) -> N1 at (262, 150), N2 at (298, 150), opens at 0.02s
    User: master:breaker3 id=BRK1 x=280 y=150 orient=0
      PARAM: Name = MainBreaker
      PARAM: status = closed
      PARAM: t_open = 0.02

    ! Receiving LoadBus from (320, 150) to (400, 150)
    Bus: LoadBus id=B2 x=320 y=150 length=80 vbase=138.0 phases=3

    ! Fixed load at (420, 168) -> N at (420, 150)
    UserCmp: master:fixed_load id=LD1 x=420 y=168 orient=0
      PARAM: Name = SubLoad
      PARAM: PO = 25.0
      PARAM: QO = 5.0
      PARAM: VBO = 138.0

    Wire Orthogonal: (100, 150) (110, 150)
    Wire: 190 150 202 150
    Wire Orthogonal: id=W_Z_BRK (238, 150) (262, 150)
    Wire: (298, 150) (320, 150)
    Wire: (400, 150) (420, 150)
`;

    assert.equal(isPscadV4Text(v4Psc), true);

    const xml = convertV4PscToPscxXml(v4Psc);
    const project = parsePscadV4(v4Psc);
    const roundTripProject = parsePscx(xml);

    assert.equal(project.name, "RadialFeederV4");
    assert.equal(project.projectType, "case");
    assert.equal(project.settings.timeStepUs, 50);
    assert.equal(project.settings.plotStepUs, 100);
    assert.equal(project.settings.durationSec, 0.06);
    assert.equal(project.settings.frequencyHz, 60);
    assert.equal(project.settings.startType, "flat");
    assert.equal(project.settings.enableCda, true);

    assert.equal(project.rootModule.components.length, 4);
    assert.equal(project.rootModule.buses.length, 2);
    assert.equal(project.rootModule.wires.length, 5);
    assert.equal(roundTripProject.rootModule.components.length, 4);
    assert.ok(project.rawProjectXml?.some((s) => s.includes("<GlobalSubstitutions")));

    // Verify GlobalSubstitution expansion in component parameters
    const feeder = project.rootModule.components.find((c) => c.id === "Z1");
    assert.ok(feeder);
    assert.equal(feeder.parameters["R"], 1.5);
    assert.equal(feeder.parameters["L"], 0.01);

    // Lower to EMT netlist and simulate through EmtSolver
    const netlist = extractEmtNetlist(project);
    assert.ok(netlist.sources.length >= 1, "Netlist should contain source");
    assert.ok(
      netlist.branches.some((b) => b.kind === "switch"),
      "Netlist should contain breaker switch",
    );
    assert.ok(
      netlist.branches.some((b) => b.kind === "rlc"),
      "Netlist should contain RLC/load branches",
    );

    const solver = new EmtSolver(netlist, {
      timeStepSec: project.settings.timeStepUs * 1e-6,
      durationSec: project.settings.durationSec,
      enableCda: project.settings.enableCda,
    });
    const simResult = solver.solve();
    assert.equal(simResult.metrics.totalSteps, 1200);
    assert.ok(simResult.metrics.switchingEvents >= 1, "Breaker should trip at t = 0.02s");

    const vLoad = simResult.busVoltages.get("B2");
    assert.ok(vLoad !== undefined, "Should record LoadBus voltage");
    // Pre-trip (steps 100..350) energized near 138 kV L-L -> ~112.7 kV peak phase
    let maxPreTrip = 0;
    for (let k = 100; k < 350; k++) {
      maxPreTrip = Math.max(maxPreTrip, Math.abs(vLoad[k]!));
    }
    assert.ok(maxPreTrip > 50e3 && maxPreTrip < 150e3, `Expected energized pre-trip voltage, got ${maxPreTrip}`);

    // Post-trip (steps 1050..1199, t > 52.5ms) decays near zero
    let maxPostTrip = 0;
    for (let k = 1050; k < 1200; k++) {
      maxPostTrip = Math.max(maxPostTrip, Math.abs(vLoad[k]!));
    }
    assert.ok(maxPostTrip < 2e3, `Expected decayed post-trip voltage, got ${maxPostTrip}`);
  });

  it("parses a .psl library with multiple custom DEFINITION blocks, ports, parameters, scripts, submodules, and SUBST", () => {
    const v4Psl = `
PSCAD 4.2
DATA-FORMAT = 4.1
SECTION: Project {
  Name = CustomProtectionLib
  Type = Library
}

SETTINGS: {
  time_step = 25
  time_duration = 0.5
  f = 50
  StartType = snapshot
}

SUBST: {
  DEFAULT_GAIN = 4.0
  SERIES_R = 2.2
}

SECTION: Dependencies
  master.psl
END-SECTION

DEFINITION: GainStage {
  classid = UserCmpDefn
  description = "Custom signal gain stage"
  PORTS: {
    PORT: In1 (-36, 0) kind=signal dim=1
    PORT: Out (36, 0) kind=signal dim=1
  }
  PARAMETERS: {
    K = $(DEFAULT_GAIN) type=Real unit="pu" desc="Proportional gain"
  }
  SCRIPT: Fortran {
    $Out = $K * $In1
  }
}

DEFINITION: FeederModule {
  classid = UserCmpDefn
  description = "Hierarchical feeder submodule"
  GRAPHIC: {
    PORT: PinIn (-54, 0) kind=electrical dim=3
    PORT: PinOut (54, 0) kind=electrical dim=3
  }
  PARAMLIST: {
    R_val = $(SERIES_R) type=Real unit="ohm"
  }
  SCHEMATIC: {
    UserCmp: master:port id=P_IN x=-54 y=0
      PARAM: Name = PinIn
    UserCmp: master:resistor id=R_MOD x=0 y=0 orient=0
      PARAM: R = $(SERIES_R)
    UserCmp: master:port id=P_OUT x=54 y=0
      PARAM: Name = PinOut
    Wire: (-54, 0) (-18, 0)
    Wire: (18, 0) (54, 0)
  }
}
`;

    assert.equal(isPscadV4Text(v4Psl), true);

    const xml = convertV4PscToPscxXml(v4Psl);
    const project = parsePscadV4(v4Psl);
    const roundTrip = parsePscx(xml);

    assert.equal(project.name, "CustomProtectionLib");
    assert.equal(project.projectType, "library");
    assert.equal(project.settings.timeStepUs, 25);
    assert.equal(project.settings.frequencyHz, 50);
    assert.equal(project.settings.startType, "snapshot");
    assert.deepEqual(project.linkedLibraries, ["master.psl"]);
    assert.ok(project.rawProjectXml?.some((s) => s.includes("DEFAULT_GAIN")));

    // Both definitions registered in project.definitions
    assert.ok(project.definitions?.has("GainStage"));
    assert.ok(project.definitions?.has("FeederModule"));

    const gainDef = project.definitions?.get("GainStage");
    assert.equal(gainDef?.description, "Custom signal gain stage");
    assert.equal(gainDef?.ports?.length, 2);
    assert.equal(gainDef?.ports?.[0]?.name, "In1");
    assert.equal(gainDef?.ports?.[0]?.kind, "signal");
    assert.equal(gainDef?.ports?.[1]?.name, "Out");
    assert.ok(gainDef?.formXml?.includes("<value>4.0</value>"));
    assert.ok(gainDef?.scriptSegments?.has("fortran"));

    // FeederModule has a schematic -> also registered in subModules
    assert.ok(project.subModules.has("FeederModule"));
    const feederMod = project.subModules.get("FeederModule")!;
    assert.equal(feederMod.description, "Hierarchical feeder submodule");
    assert.equal(feederMod.components.length, 3);
    assert.equal(feederMod.wires.length, 2);
    assert.equal(feederMod.parameterDefaults?.["R_val"], "2.2");

    // Round-trip XML parity check
    assert.equal(roundTrip.projectType, "library");
    assert.equal(roundTrip.subModules.size, project.subModules.size);
    assert.equal(roundTrip.definitions?.size, project.definitions?.size);
  });

  it("supports projectName override, comma-delimited V4 UserCmp/PORT syntax, and Bus vertex lists", () => {
    const compactV4 = `
PSCAD
DATA-FORMAT 4.0
SETTINGS:
  time_step = 0.05 [ms]
  time_duration = 100 [ms]
  f = 60

DEFINITION: TapBlock
  PORT: A, -18, 0, electrical, 3
  PORT: B, 18, 0, electrical, 3
  PARAMLIST: Description
    Description = "Compact V4 block"
  END-PARAMLIST
END-DEFINITION

SCHEMATIC:
  UserCmp, 10, master:source3, 64, 100, 0, 0, 0
    Name = "SrcA"
    V = 230.0
  Bus: MainBus (100, 100) (200, 100) vbase=230.0 phases=3
  UserCmp: master:resistor id=20 pos=(230, 100) rotation=90 mirror=true
    PARAM: R = 10.0
  Wire: (100, 100) -> (212, 100)
`;

    const xml = convertV4PscToPscxXml(compactV4, "OverrideCaseName");
    const project = parsePscadV4(compactV4, "OverrideCaseName");
    const parsedFromXml = parsePscx(xml);

    assert.equal(project.name, "OverrideCaseName");
    assert.equal(parsedFromXml.name, "OverrideCaseName");
    assert.equal(project.projectType, "case");
    assert.equal(project.settings.timeStepUs, 50);
    assert.equal(project.settings.durationSec, 0.1);
    assert.equal(project.settings.frequencyHz, 60);

    const tapDef = project.definitions?.get("TapBlock");
    assert.equal(tapDef?.description, "Compact V4 block");
    assert.equal(tapDef?.ports?.length, 2);
    assert.equal(tapDef?.ports?.[0]?.dimension, 3);

    assert.equal(project.rootModule.components.length, 2);
    assert.equal(project.rootModule.buses.length, 1);
    assert.equal(project.rootModule.buses[0]?.name, "MainBus");
    assert.equal(project.rootModule.buses[0]?.length, 100);
    assert.equal(project.rootModule.buses[0]?.voltageBaseKv, 230);
    assert.equal(project.rootModule.wires.length, 1);

    const rCmp = project.rootModule.components.find((c) => c.id === "20");
    assert.equal(rCmp?.rotation, 90);
    assert.equal(rCmp?.mirror, true);
  });
});
