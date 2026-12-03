// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

describe("SysML v2 Comprehensive Standard Library Expansion (Phase 4)", () => {
  it("hydrates expanded 1467-symbol standard library snapshot instantly (< 50ms)", () => {
    const ws = createSysML2WorkspaceIndex();
    const start = performance.now();
    const uri = loadEmbeddedKerMLStdlib(ws);
    const elapsed = performance.now() - start;

    assert.strictEqual(uri, "sysml2://stdlib/KerML.sysml");
    assert.ok(elapsed < 50, `Snapshot hydration must be fast (< 50ms), took ${elapsed.toFixed(2)}ms`);

    const unified = ws.getIndex({ eager: true });
    assert.ok(unified.symbols.size >= 1467, `Expected >= 1467 stdlib symbols, got ${unified.symbols.size}`);
  });

  it("indexes and verifies all standard library packages across domains", () => {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);
    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const expectedPackages = [
      "ScalarValues",
      "Base",
      "Objects",
      "Occurrences",
      "CoreTypes",
      "Collections",
      "VectorValues",
      "Control",
      "Transfers",
      "Performances",
      "ISQBase",
      "ISQSpaceTime",
      "ISQMechanics",
      "ISQThermodynamics",
      "ISQElectromagnetism",
      "ISQAcoustics",
      "ISQOptics",
      "ISQ",
      "SIBaseUnits",
      "SIDerivedUnits",
      "SI",
      "USCustomaryUnits",
      "CauseAndEffect",
      "SpatialFrames",
      "StateMachines",
    ];

    for (const pkg of expectedPackages) {
      const entries = db.byName(pkg);
      assert.ok(entries.length > 0, `Package '${pkg}' must be indexed in stdlib`);
    }
  });

  it("verifies comprehensive ISO/IEC 80000 ISQ quantities across multiple engineering domains", () => {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);
    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const isqQuantities = [
      // Space and time
      "Time",
      "Duration",
      "Period",
      "Length",
      "Width",
      "Height",
      "Distance",
      "Position",
      "Displacement",
      "Radius",
      "Diameter",
      "Thickness",
      "Area",
      "Volume",
      "Angle",
      "SolidAngle",
      "Velocity",
      "LinearVelocity",
      "Speed",
      "AngularVelocity",
      "Acceleration",
      "LinearAcceleration",
      "AngularAcceleration",
      "Frequency",
      // Mechanics
      "Mass",
      "MassDensity",
      "Momentum",
      "AngularMomentum",
      "MomentOfInertia",
      "Force",
      "Weight",
      "Torque",
      "Stress",
      "Strain",
      "Work",
      "Energy",
      "KineticEnergy",
      "PotentialEnergy",
      "Power",
      // Fluid dynamics
      "DynamicViscosity",
      "KinematicViscosity",
      "SurfaceTension",
      "VolumeFlowRate",
      "MassFlowRate",
      "ReynoldsNumber",
      "MachNumber",
      // Thermodynamics
      "ThermodynamicTemperature",
      "CelsiusTemperature",
      "Heat",
      "HeatFlowRate",
      "ThermalConductivity",
      "SpecificHeatCapacity",
      "Entropy",
      "Enthalpy",
      "InternalEnergy",
      // Electromagnetism
      "ElectricCurrent",
      "ElectricCharge",
      "Voltage",
      "ElectricPotential",
      "ElectromotiveForce",
      "ElectricFieldStrength",
      "MagneticFlux",
      "MagneticFluxDensity",
      "Permittivity",
      "Permeability",
      "Conductance",
      "Resistivity",
      "Inductance",
      "Impedance",
      "Reactance",
      // Chemistry & Light
      "AmountOfSubstance",
      "MolarMass",
      "LuminousIntensity",
      "LuminousFlux",
      "Illuminance",
      "Luminance",
    ];

    for (const q of isqQuantities) {
      const entries = db.byName(q);
      assert.ok(entries.length > 0, `ISQ quantity '${q}' must be present in stdlib`);
    }
  });

  it("verifies unified SI unit symbols, prefixes, and derived quantities", () => {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);
    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const siSymbols = [
      "s",
      "kg",
      "m",
      "A",
      "K",
      "mol",
      "cd",
      "N",
      "Pa",
      "kPa",
      "MPa",
      "bar",
      "J",
      "kJ",
      "W",
      "kW",
      "MW",
      "V",
      "kV",
      "C",
      "ohm",
      "F",
      "uF",
      "H",
      "mH",
      "Hz",
      "kHz",
      "MHz",
      "GHz",
      "rad",
      "sr",
      "kat",
      "degC",
      // Scaled names
      "Millimetre",
      "Centimetre",
      "Kilometre",
      "Gram",
      "Milligram",
      "Millisecond",
      "Minute",
      "Hour",
      "Day",
      "Kilowatt",
      "Kilojoule",
      "Kilopascal",
      "Bar",
      "Litre",
      // Prefixes
      "Kilo",
      "Mega",
      "Giga",
      "Tera",
      "Milli",
      "Micro",
      "Nano",
      "Pico",
      "kilo",
      "mega",
      "giga",
      "milli",
      "micro",
      "nano",
      "pico",
    ];

    for (const s of siSymbols) {
      const entries = db.byName(s);
      assert.ok(entries.length > 0, `SI symbol/prefix '${s}' must be present in stdlib`);
    }
  });

  it("verifies US Customary and Imperial units coverage", () => {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);
    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const usUnits = [
      "Inch",
      "inch",
      "Foot",
      "ft",
      "Yard",
      "yd",
      "Mile",
      "mi",
      "SquareFoot",
      "Acre",
      "Pound",
      "lb",
      "lbf",
      "Slug",
      "Ton",
      "Gallon",
      "gal",
      "PoundPerSquareInch",
      "psi",
      "ksi",
      "BritishThermalUnit",
      "Btu",
      "Horsepower",
      "hp",
      "MilePerHour",
      "mph",
      "DegreeFahrenheit",
      "degF",
      "Rankine",
    ];

    for (const u of usUnits) {
      const entries = db.byName(u);
      assert.ok(entries.length > 0, `US Customary unit '${u}' must be present in stdlib`);
    }
  });

  it("verifies CauseAndEffect and SpatialFrames safety and geometric types", () => {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);
    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const safetyTypes = [
      "Cause",
      "Effect",
      "Causation",
      "CausalConnection",
      "Hazard",
      "FailureMode",
      "Fault",
      "HazardousEvent",
      "Risk",
      "HazardousState",
      "Mitigation",
      "SafetyCase",
      "SafetyRequirement",
    ];
    for (const st of safetyTypes) {
      const entries = db.byName(st);
      assert.ok(entries.length > 0, `Safety type '${st}' must be present in stdlib`);
    }

    const spatialTypes = [
      "SpatialFrame",
      "WorldFrame",
      "CoordinateFrame",
      "CartesianFrame",
      "Cartesian3DFrame",
      "PositionVector",
      "OrientationVector",
      "Orientation",
      "DisplacementVector",
      "Transform",
      "Transform3D",
      "Point3D",
    ];
    for (const spt of spatialTypes) {
      const entries = db.byName(spt);
      assert.ok(entries.length > 0, `Spatial type '${spt}' must be present in stdlib`);
    }

    const stateTypes = ["StateDefinition", "Transition", "Trigger", "Guard", "EntryAction", "ExitAction", "DoAction"];
    for (const st of stateTypes) {
      const entries = db.byName(st);
      assert.ok(entries.length > 0, `State machine type '${st}' must be present in stdlib`);
    }
  });

  it("resolves user model types importing from expanded standard library packages", async () => {
    const { parser } = await createWasmParser(sysmlWasm);
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);

    const userModel = `
      package UserRoboticsSystem {
        import ScalarValues::*;
        import ISQ::*;
        import SI::*;
        import USCustomaryUnits::*;
        import CauseAndEffect::*;
        import SpatialFrames::*;
        import StateMachines::*;

        part def AutonomousRover {
          attribute dt : Duration;
          attribute period : Period;
          attribute robotWidth : Width;
          attribute robotHeight : Height;
          attribute thermalEnthalpy : Enthalpy;
          attribute coilInductance : Inductance;
          attribute capStorage : Capacitance;

          attribute roverSpeed : mph;
          attribute terrainArea : Acre;
          attribute tirePressure : psi;

          attribute motorPower : Kilowatt;
          attribute batteryCapacity : Kilojoule;
          attribute cabinPressure : Kilopascal;
          attribute coolantVolume : Litre;

          item world : WorldFrame;
          item hazardLink : CausalConnection;
          item certification : SafetyCase;
          item fsm : StateDefinition;
        }
      }
    `;

    const userUri = "file:///workspace/UserRoboticsSystem.sysml";
    ws.register(userUri, () => {
      const tree = parser.parse(userModel);
      return tree ? (tree.rootNode as any) : null;
    });

    const unified = await ws.getIndexAsync();
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const roverDefs = db.byName("AutonomousRover");
    assert.strictEqual(roverDefs.length, 1);
    const rover = roverDefs[0];
    const children = db.childrenOf(rover.id);

    const checkAttributeType = (attrName: string, expectedTypeName: string) => {
      const attr = children.find((c: any) => c.name === attrName);
      assert.ok(attr, `Child attribute '${attrName}' must exist`);
      const resolved = qe.fetch("resolvedType", attr.id);
      assert.ok(resolved, `Type of '${attrName}' must resolve`);
      assert.strictEqual(
        (resolved as any).name,
        expectedTypeName,
        `'${attrName}' must resolve to '${expectedTypeName}'`,
      );
    };

    checkAttributeType("dt", "Duration");
    checkAttributeType("period", "Period");
    checkAttributeType("robotWidth", "Width");
    checkAttributeType("robotHeight", "Height");
    checkAttributeType("thermalEnthalpy", "Enthalpy");
    checkAttributeType("coilInductance", "Inductance");
    checkAttributeType("capStorage", "Capacitance");
    checkAttributeType("roverSpeed", "mph");
    checkAttributeType("terrainArea", "Acre");
    checkAttributeType("tirePressure", "psi");
    checkAttributeType("motorPower", "Kilowatt");
    checkAttributeType("batteryCapacity", "Kilojoule");
    checkAttributeType("cabinPressure", "Kilopascal");
    checkAttributeType("coolantVolume", "Litre");
    checkAttributeType("world", "WorldFrame");
    checkAttributeType("hazardLink", "CausalConnection");
    checkAttributeType("certification", "SafetyCase");
    checkAttributeType("fsm", "StateDefinition");
  });

  it("resolves types from Objects, Occurrences, Performances, VectorValues, ISQ domain packages, and expanded SI units", async () => {
    const { parser } = await createWasmParser(sysmlWasm);
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws);

    const userModel = `
      package MultiDomainKermlValidation {
        import Base::*;
        import ScalarValues::*;
        import Objects::*;
        import Occurrences::*;
        import Performances::*;
        import Collections::*;
        import VectorValues::*;
        import ISQBase::*;
        import ISQSpaceTime::*;
        import ISQMechanics::*;
        import ISQThermodynamics::*;
        import ISQElectromagnetism::*;
        import ISQAcoustics::*;
        import ISQOptics::*;
        import SIBaseUnits::*;
        import SIDerivedUnits::*;
        import SI::*;

        part def OpticalAcousticSensorRig {
          attribute scalarVal : NumericalValue;
          attribute positionVec : CartesianThreeVectorValue;
          attribute acousticLevel : SoundPressure;
          attribute cSound : SpeedOfSound;
          attribute lensFocal : FocalLength;
          attribute indexN : RefractiveIndex;
          attribute beamFlux : RadiantFlux;
          attribute elasticModulus : YoungsModulus;
          attribute heatCond : ThermalResistance;
          attribute coilMutual : MutualInductance;
          attribute powerFactor : PowerFactor;
          attribute magField : Tesla;
          attribute magFluxDensity : T;
          attribute magFlux : Wb;
          attribute batteryWh : kWh;
          attribute freqGHz : GHz;
          attribute currentMa : mA;

          item physObj : PhysicalObject;
          item timeSlice : TimeSlice;
          item orderedTuple : Tuple;
          action boolCheck : BooleanEvaluation;
        }
      }
    `;

    const userUri = "file:///workspace/MultiDomainKermlValidation.sysml";
    ws.register(userUri, () => {
      const tree = parser.parse(userModel);
      return tree ? (tree.rootNode as any) : null;
    });

    const unified = await ws.getIndexAsync();
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const rig = db.byName("OpticalAcousticSensorRig")[0];
    assert.ok(rig, "OpticalAcousticSensorRig must be indexed");
    const children = db.childrenOf(rig.id);

    const expectResolved = (usageName: string, expectedTypeName: string) => {
      const usage = children.find((c: any) => c.name === usageName);
      assert.ok(usage, `Usage '${usageName}' must exist`);
      const resolved = qe.fetch("resolvedType", usage.id);
      assert.ok(resolved, `Type of '${usageName}' must resolve`);
      assert.strictEqual((resolved as any).name, expectedTypeName);
    };

    expectResolved("scalarVal", "NumericalValue");
    expectResolved("positionVec", "CartesianThreeVectorValue");
    expectResolved("acousticLevel", "SoundPressure");
    expectResolved("cSound", "SpeedOfSound");
    expectResolved("lensFocal", "FocalLength");
    expectResolved("indexN", "RefractiveIndex");
    expectResolved("beamFlux", "RadiantFlux");
    expectResolved("elasticModulus", "YoungsModulus");
    expectResolved("heatCond", "ThermalResistance");
    expectResolved("coilMutual", "MutualInductance");
    expectResolved("powerFactor", "PowerFactor");
    expectResolved("magField", "Tesla");
    expectResolved("magFluxDensity", "T");
    expectResolved("magFlux", "Wb");
    expectResolved("batteryWh", "kWh");
    expectResolved("freqGHz", "GHz");
    expectResolved("currentMa", "mA");
    expectResolved("physObj", "PhysicalObject");
    expectResolved("timeSlice", "TimeSlice");
    expectResolved("orderedTuple", "Tuple");
    expectResolved("boolCheck", "BooleanEvaluation");
  });
});
