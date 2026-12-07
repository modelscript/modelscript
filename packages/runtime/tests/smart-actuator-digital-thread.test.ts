// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateGenericDigitalThread, type GenericWorkspaceFile } from "../src/interop/generic_digital_thread.js";

const SMART_ACTUATOR_SYSML = `package HumanoidSmartActuator {
  private import ScalarValues::*;

  port def CanFdPort {
    attribute torqueCmdNm : Real;
    attribute torqueScale : Real;
  }

  port def PwmGatePort {
    attribute deadTimeNs : Real;
    attribute busVoltageV : Real;
  }

  port def ThreePhasePort {
    attribute shuntResistanceOhm : Real;
    attribute phaseCurrentA : Real;
  }

  state def ActuatorSafetyMode {
    attribute torqueCmdNm : Real;
    attribute windingTempC : Real;
    entry; then off;
    state off;
    state torqueControl;
    state thermalDerate;
    state safeStop;

    transition off_to_run
      first off
      if torqueCmdNm <= 45.0
      then torqueControl;
    transition run_to_derate
      first torqueControl
      if windingTempC > 110.0
      then thermalDerate;
    transition derate_to_stop
      first thermalDerate
      if windingTempC > 130.0
      then safeStop;
  }

  part def SmartActuatorSystem {
    // @thread: maxTorqueNm <-> Modelica::SmartActuatorDrive.tau_max
    // @thread: maxTorqueNm <-> foc_shield.c::TAU_MAX_NM
    // @thread: canTorqueScale <-> actuator_bus.dbc::TorqueCmd_scale
    // @thread: canTorqueScale <-> foc_shield.c::TAU_SCALE
    // @thread: deadTimeNs <-> foc_shield.c::DEADTIME_NS
    // @thread: shuntResistanceOhm <-> inverter.kicad_sch::R_SHUNT
    // @thread: shuntResistanceOhm <-> foc_shield.c::R_SHUNT_OHM
    // @thread: busVoltageV <-> inverter.kicad_sch::V_BUS
    // @thread: busVoltageV <-> Modelica::SmartActuatorDrive.V_bus
    attribute maxTorqueNm : Real = 45.0;
    attribute canTorqueScale : Real = 0.01;
    attribute deadTimeNs : Real = 500.0;
    attribute shuntResistanceOhm : Real = 0.005;
    attribute busVoltageV : Real = 48.0;
    attribute peakWindingTempC : Real = 112.5;
  }

  requirement def TorqueEnvelopeReq {
    subject sys : SmartActuatorSystem;
    require constraint { sys.maxTorqueNm <= 45.0 }
  }

  requirement def WindingThermalReq {
    subject sys : SmartActuatorSystem;
    require constraint { sys.peakWindingTempC <= 130.0 }
  }

  requirement def DeadTimeInterlockReq {
    subject sys : SmartActuatorSystem;
    require constraint { sys.deadTimeNs >= 500.0 }
  }

  satisfy TorqueEnvelopeReq by SmartActuatorSystem;
  satisfy WindingThermalReq by SmartActuatorSystem;
  satisfy DeadTimeInterlockReq by SmartActuatorSystem;
}`;

const SMART_ACTUATOR_MO = `model SmartActuatorDrive "Humanoid PMSM Smart Actuator + Thermal DAE"
  parameter Real tau_max = 45.0 "Max continuous joint torque [Nm]";
  parameter Real V_bus = 48.0 "Inverter DC bus voltage [V]";
  parameter Real R_shunt = 0.005 "Phase current sense shunt [Ohm]";
  parameter Real T_winding_max = 130.0 "Max allowable winding temp [degC]";
  Real omega(start = 0.0);
  Real T_winding(start = 25.0);
equation
  0.04 * der(omega) = tau_max - 0.8 * omega;
  18.0 * der(T_winding) = 145.0 - 1.6 * (T_winding - 25.0);
end SmartActuatorDrive;`;

const SMART_ACTUATOR_C = `#include <stdint.h>

#define TAU_MAX_NM 45.0
#define TAU_SCALE 0.01
#define TAU_MAX_RAW 4500
#define DEADTIME_NS 500
#define R_SHUNT_OHM 0.005

int16_t foc_safety_step(double vla_torque_nm, double winding_temp_c) {
  double clamped = vla_torque_nm;
  if (winding_temp_c > 110.0) {
    clamped = clamped * 0.65;
  }
  if (clamped > TAU_MAX_NM) clamped = TAU_MAX_NM;
  if (clamped < -TAU_MAX_NM) clamped = -TAU_MAX_NM;
  double raw_d = clamped / TAU_SCALE;
  int32_t raw = (int32_t)raw_d;
  if (raw > TAU_MAX_RAW) raw = TAU_MAX_RAW;
  if (raw < -TAU_MAX_RAW) raw = -TAU_MAX_RAW;
  return (int16_t)raw;
}`;

const SMART_ACTUATOR_SCH = `(kicad_sch
  (version 20231120)
  (generator "eeschema")
  (symbol (lib_id "Device:R") (at 100 80 0)
    (property "Reference" "R_SHUNT")
    (property "Value" "5m")
    (property "Footprint" "Resistor_SMD:R_2512")
  )
  (symbol (lib_id "power:48V") (at 80 60 0)
    (property "Reference" "V_BUS")
    (property "Value" "48V")
  )
)`;

const SMART_ACTUATOR_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "V_BUS")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_2512"
    (layer "F.Cu")
    (at 30 30)
    (property "Reference" "R_SHUNT")
    (property "Value" "5m")
    (pad "1" smd rect (at -2.5 0) (size 1.6 3.2) (layers "F.Cu" "F.Mask") (net 1 "V_BUS"))
    (pad "2" smd rect (at 2.5 0) (size 1.6 3.2) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (gr_rect (start 0 0) (end 60 60) (layer "Edge.Cuts") (width 0.15))
)`;

const SMART_ACTUATOR_DBC = `VERSION ""
NS_ :
BS_:

BU_: VLAHost ActuatorMCU

BO_ 256 VLA_Torque_Cmd: 8 VLAHost
 SG_ TorqueCmd : 0|16@1- (0.01,0) [-45|45] "Nm" ActuatorMCU`;

function buildNominalFiles(): GenericWorkspaceFile[] {
  return [
    {
      uri: "file:///sandbox/SmartActuator.sysml",
      fileName: "SmartActuator.sysml",
      content: SMART_ACTUATOR_SYSML,
      lang: "sysml2",
    },
    { uri: "file:///sandbox/actuator.mo", fileName: "actuator.mo", content: SMART_ACTUATOR_MO, lang: "modelica" },
    { uri: "file:///sandbox/foc_shield.c", fileName: "foc_shield.c", content: SMART_ACTUATOR_C, lang: "c" },
    {
      uri: "file:///sandbox/inverter.kicad_sch",
      fileName: "inverter.kicad_sch",
      content: SMART_ACTUATOR_SCH,
      lang: "kicad",
    },
    {
      uri: "file:///sandbox/inverter.kicad_pcb",
      fileName: "inverter.kicad_pcb",
      content: SMART_ACTUATOR_PCB,
      lang: "kicad",
    },
    {
      uri: "file:///sandbox/actuator_bus.dbc",
      fileName: "actuator_bus.dbc",
      content: SMART_ACTUATOR_DBC,
      lang: "can-dbc",
    },
  ];
}

describe("Smart Actuator 6-File Physical AI Digital Thread", () => {
  it("proves SAT with zero conflicts across SysML2, Modelica, C99, KiCad, and CAN-DBC", () => {
    const res = evaluateGenericDigitalThread(buildNominalFiles());
    assert.strictEqual(
      res.isSat,
      true,
      `Expected SAT but got conflicts: ${res.conflicts.map((c) => c.explanation).join("; ")}`,
    );
    assert.strictEqual(res.conflicts.length, 0);
    assert.ok(res.variableLinks.length >= 9, `Expected >=9 variable links, got ${res.variableLinks.length}`);
    assert.ok(res.domains.includes("C99"));
    assert.ok(res.domains.includes("KiCad"));
    assert.ok(res.domains.includes("CAN-DBC"));
  });

  it("detects H-bridge shoot-through when C DEADTIME_NS is set to 0", () => {
    const files = buildNominalFiles();
    files[2] = { ...files[2]!, content: SMART_ACTUATOR_C.replace("#define DEADTIME_NS 500", "#define DEADTIME_NS 0") };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(res.conflicts.some((c) => c.explanation.includes("DEADTIME_NS") || c.explanation.includes("deadTimeNs")));
    assert.ok(res.artifacts[2]!.diagnostics.some((d) => d.code === "C_HBRIDGE_SHOOT_THROUGH"));
  });

  it("detects signed int16 torque wraparound via BitVectorTheoryOracle when TAU_MAX_RAW > 32767", () => {
    const files = buildNominalFiles();
    files[2] = {
      ...files[2]!,
      content: SMART_ACTUATOR_C.replace("#define TAU_MAX_RAW 4500", "#define TAU_MAX_RAW 45000"),
    };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(res.conflicts.some((c) => c.theoryName === "BitVectorTheoryOracle"));
    assert.ok(res.artifacts[2]!.diagnostics.some((d) => d.code === "BITVECTOR_INT16_OVERFLOW"));
  });

  it("detects CAN-DBC scale drift (0.01 -> 0.1) across CAN-DBC, SysML2, and C99", () => {
    const files = buildNominalFiles();
    files[5] = { ...files[5]!, content: SMART_ACTUATOR_DBC.replace("(0.01,0)", "(0.1,0)") };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(
      res.conflicts.some((c) => c.explanation.includes("TorqueCmd_scale") || c.explanation.includes("canTorqueScale")),
    );
  });

  it("detects KiCad shunt resistor drift (5m -> 50m) across KiCad schematic, PCB, SysML2, and C99", () => {
    const files = buildNominalFiles();
    files[3] = { ...files[3]!, content: SMART_ACTUATOR_SCH.replace('"5m"', '"50m"') };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(res.conflicts.some((c) => c.explanation.includes("R_SHUNT")));
    assert.ok(
      res.artifacts[3]!.diagnostics.some(
        (d) => d.code === "POLYGLOT_KICAD_SCH_PCB_DRIFT" || d.code === "POLYGLOT_THREAD_DRIFT",
      ),
    );
  });
});
