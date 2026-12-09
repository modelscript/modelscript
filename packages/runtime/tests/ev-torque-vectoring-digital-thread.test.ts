// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateGenericDigitalThread, type GenericWorkspaceFile } from "../src/interop/generic_digital_thread.js";

export const EV_TORQUE_AUTOSAR = `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>ChassisControl</SHORT-NAME>
      <ELEMENTS>
        <SENDER-RECEIVER-INTERFACE>
          <SHORT-NAME>YawRateIf</SHORT-NAME>
          <DATA-ELEMENTS>
            <VARIABLE-DATA-PROTOTYPE>
              <SHORT-NAME>YawRateRadS</SHORT-NAME>
              <TYPE-TREF>/ChassisControl/Float32</TYPE-TREF>
            </VARIABLE-DATA-PROTOTYPE>
          </DATA-ELEMENTS>
        </SENDER-RECEIVER-INTERFACE>
        <SENDER-RECEIVER-INTERFACE>
          <SHORT-NAME>RearTorqueSplitIf</SHORT-NAME>
          <DATA-ELEMENTS>
            <VARIABLE-DATA-PROTOTYPE>
              <SHORT-NAME>TorqueCmdL</SHORT-NAME>
              <TYPE-TREF>/ChassisControl/TorqueNmType</TYPE-TREF>
            </VARIABLE-DATA-PROTOTYPE>
            <VARIABLE-DATA-PROTOTYPE>
              <SHORT-NAME>TorqueCmdR</SHORT-NAME>
              <TYPE-TREF>/ChassisControl/TorqueNmType</TYPE-TREF>
            </VARIABLE-DATA-PROTOTYPE>
          </DATA-ELEMENTS>
        </SENDER-RECEIVER-INTERFACE>
        <COMPU-METHOD>
          <SHORT-NAME>CM_TorqueCmd</SHORT-NAME>
          <COMPU-INTERNAL-TO-PHYS>
            <COMPU-SCALES>
              <COMPU-SCALE>
                <COMPU-RATIONAL-COEFFS>
                  <COMPU-NUMERATOR>
                    <V>-500</V>
                    <V>0.25</V>
                  </COMPU-NUMERATOR>
                  <COMPU-DENOMINATOR>
                    <V>1</V>
                  </COMPU-DENOMINATOR>
                </COMPU-RATIONAL-COEFFS>
              </COMPU-SCALE>
            </COMPU-SCALES>
          </COMPU-INTERNAL-TO-PHYS>
        </COMPU-METHOD>
        <DATA-CONSTR>
          <SHORT-NAME>DC_TorqueCmd</SHORT-NAME>
          <DATA-CONSTR-RULES>
            <DATA-CONSTR-RULE>
              <PHYS-CONSTRS>
                <LOWER-LIMIT>-450</LOWER-LIMIT>
                <UPPER-LIMIT>450</UPPER-LIMIT>
              </PHYS-CONSTRS>
            </DATA-CONSTR-RULE>
          </DATA-CONSTR-RULES>
        </DATA-CONSTR>
        <I-SIGNAL>
          <SHORT-NAME>ISig_TorqueCmdL</SHORT-NAME>
          <LENGTH>12</LENGTH>
        </I-SIGNAL>
        <SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
          <SHORT-NAME>YawRateSensorSwc</SHORT-NAME>
          <PORTS>
            <P-PORT-PROTOTYPE>
              <SHORT-NAME>YawRateOut</SHORT-NAME>
              <PROVIDED-INTERFACE-TREF>/ChassisControl/YawRateIf</PROVIDED-INTERFACE-TREF>
            </P-PORT-PROTOTYPE>
          </PORTS>
          <INTERNAL-BEHAVIORS>
            <SWC-INTERNAL-BEHAVIOR>
              <SHORT-NAME>YawRateSensor_IB</SHORT-NAME>
              <RUNNABLES>
                <RUNNABLE-ENTITY>
                  <SHORT-NAME>Run_YawSample_10ms</SHORT-NAME>
                  <MINIMUM-START-INTERVAL>0.001</MINIMUM-START-INTERVAL>
                </RUNNABLE-ENTITY>
              </RUNNABLES>
              <EVENTS>
                <TIMING-EVENT>
                  <SHORT-NAME>TE_Yaw_10ms</SHORT-NAME>
                  <START-ON-EVENT-REF>Run_YawSample_10ms</START-ON-EVENT-REF>
                  <PERIOD>0.01</PERIOD>
                </TIMING-EVENT>
              </EVENTS>
            </SWC-INTERNAL-BEHAVIOR>
          </INTERNAL-BEHAVIORS>
        </SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
        <APPLICATION-SW-COMPONENT-TYPE>
          <SHORT-NAME>TorqueVectoringSwc</SHORT-NAME>
          <PORTS>
            <R-PORT-PROTOTYPE>
              <SHORT-NAME>YawRateIn</SHORT-NAME>
              <REQUIRED-INTERFACE-TREF>/ChassisControl/YawRateIf</REQUIRED-INTERFACE-TREF>
            </R-PORT-PROTOTYPE>
            <P-PORT-PROTOTYPE>
              <SHORT-NAME>RearTorqueSplitOut</SHORT-NAME>
              <PROVIDED-INTERFACE-TREF>/ChassisControl/RearTorqueSplitIf</PROVIDED-INTERFACE-TREF>
            </P-PORT-PROTOTYPE>
          </PORTS>
          <INTERNAL-BEHAVIORS>
            <SWC-INTERNAL-BEHAVIOR>
              <SHORT-NAME>TorqueVectoring_IB</SHORT-NAME>
              <RUNNABLES>
                <RUNNABLE-ENTITY>
                  <SHORT-NAME>Run_TorqueVectoring_10ms</SHORT-NAME>
                  <MINIMUM-START-INTERVAL>0.002</MINIMUM-START-INTERVAL>
                </RUNNABLE-ENTITY>
              </RUNNABLES>
              <EVENTS>
                <TIMING-EVENT>
                  <SHORT-NAME>TE_TV_10ms</SHORT-NAME>
                  <START-ON-EVENT-REF>Run_TorqueVectoring_10ms</START-ON-EVENT-REF>
                  <PERIOD>0.01</PERIOD>
                </TIMING-EVENT>
              </EVENTS>
            </SWC-INTERNAL-BEHAVIOR>
          </INTERNAL-BEHAVIORS>
        </APPLICATION-SW-COMPONENT-TYPE>
        <SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
          <SHORT-NAME>DualInverterActuatorSwc</SHORT-NAME>
          <PORTS>
            <R-PORT-PROTOTYPE>
              <SHORT-NAME>RearTorqueSplitIn</SHORT-NAME>
              <REQUIRED-INTERFACE-TREF>/ChassisControl/RearTorqueSplitIf</REQUIRED-INTERFACE-TREF>
            </R-PORT-PROTOTYPE>
          </PORTS>
          <INTERNAL-BEHAVIORS>
            <SWC-INTERNAL-BEHAVIOR>
              <SHORT-NAME>DualInverter_IB</SHORT-NAME>
              <RUNNABLES>
                <RUNNABLE-ENTITY>
                  <SHORT-NAME>Run_InverterCmd_10ms</SHORT-NAME>
                  <MINIMUM-START-INTERVAL>0.001</MINIMUM-START-INTERVAL>
                </RUNNABLE-ENTITY>
              </RUNNABLES>
              <EVENTS>
                <TIMING-EVENT>
                  <SHORT-NAME>TE_Inv_10ms</SHORT-NAME>
                  <START-ON-EVENT-REF>Run_InverterCmd_10ms</START-ON-EVENT-REF>
                  <PERIOD>0.01</PERIOD>
                </TIMING-EVENT>
              </EVENTS>
            </SWC-INTERNAL-BEHAVIOR>
          </INTERNAL-BEHAVIORS>
        </SENSOR-ACTUATOR-SW-COMPONENT-TYPE>
        <COMPOSITION-SW-COMPONENT-TYPE>
          <SHORT-NAME>EvChassisComposition</SHORT-NAME>
          <COMPONENTS>
            <SW-COMPONENT-PROTOTYPE>
              <SHORT-NAME>YawSensor</SHORT-NAME>
              <TYPE-TREF>/ChassisControl/YawRateSensorSwc</TYPE-TREF>
            </SW-COMPONENT-PROTOTYPE>
            <SW-COMPONENT-PROTOTYPE>
              <SHORT-NAME>TvCtrl</SHORT-NAME>
              <TYPE-TREF>/ChassisControl/TorqueVectoringSwc</TYPE-TREF>
            </SW-COMPONENT-PROTOTYPE>
            <SW-COMPONENT-PROTOTYPE>
              <SHORT-NAME>DualInverter</SHORT-NAME>
              <TYPE-TREF>/ChassisControl/DualInverterActuatorSwc</TYPE-TREF>
            </SW-COMPONENT-PROTOTYPE>
          </COMPONENTS>
          <CONNECTORS>
            <ASSEMBLY-SW-CONNECTOR>
              <SHORT-NAME>Conn_Yaw</SHORT-NAME>
              <PROVIDER-IREF>
                <CONTEXT-COMPONENT-REF>YawSensor</CONTEXT-COMPONENT-REF>
                <TARGET-P-PORT-REF>YawRateOut</TARGET-P-PORT-REF>
              </PROVIDER-IREF>
              <REQUESTER-IREF>
                <CONTEXT-COMPONENT-REF>TvCtrl</CONTEXT-COMPONENT-REF>
                <TARGET-R-PORT-REF>YawRateIn</TARGET-R-PORT-REF>
              </REQUESTER-IREF>
            </ASSEMBLY-SW-CONNECTOR>
            <ASSEMBLY-SW-CONNECTOR>
              <SHORT-NAME>Conn_Torque</SHORT-NAME>
              <PROVIDER-IREF>
                <CONTEXT-COMPONENT-REF>TvCtrl</CONTEXT-COMPONENT-REF>
                <TARGET-P-PORT-REF>RearTorqueSplitOut</TARGET-P-PORT-REF>
              </PROVIDER-IREF>
              <REQUESTER-IREF>
                <CONTEXT-COMPONENT-REF>DualInverter</CONTEXT-COMPONENT-REF>
                <TARGET-R-PORT-REF>RearTorqueSplitIn</TARGET-R-PORT-REF>
              </REQUESTER-IREF>
            </ASSEMBLY-SW-CONNECTOR>
          </CONNECTORS>
        </COMPOSITION-SW-COMPONENT-TYPE>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>`;

export const EV_TORQUE_DBC = `VERSION ""
NS_ :
BS_:

BU_: VCU Inverter BMS

BA_DEF_ "Baudrate" INT 10000 5000000;
BA_DEF_ BO_ "GenMsgCycleTime" INT 0 65535;
BA_DEF_ BO_ "E2EProfile" STRING ;
BA_ "Baudrate" 5000000;

BO_ 256 TORQUE_CMD_FD: 16 VCU
 SG_ TorqueCmdL : 0|12@1+ (0.25,-500) [-450|450] "Nm" Inverter
 SG_ TorqueCmdR : 12|12@1+ (0.25,-500) [-450|450] "Nm" Inverter
 SG_ DriveEnable : 24|1@1+ (1,0) [0|1] "" Inverter
 SG_ AliveCounter : 32|4@1+ (1,0) [0|15] "" Inverter
 SG_ CRC8_E2E : 40|8@1+ (1,0) [0|255] "" Inverter

BO_ 384 INV_STATUS_FD: 16 Inverter
 SG_ YawRate_rad_s : 0|16@1- (0.001,0) [-32.768|32.767] "rad/s" VCU
 SG_ InverterTemp_C : 16|8@1+ (1,-40) [-40|215] "degC" VCU
 SG_ DcBusVoltage_V : 24|16@1+ (0.1,0) [0|1000] "V" VCU,BMS

BA_ "GenMsgCycleTime" BO_ 256 10;
BA_ "E2EProfile" BO_ 256 "Profile05";
BA_ "GenMsgCycleTime" BO_ 384 10;`;

export const EV_TORQUE_MODELICA = `model EvTorqueVectoring "800V Dual-Motor EV Torque Vectoring & Split-Mu Yaw Dynamics"
  parameter Real tau_max = 450.0 "Peak rear motor torque command limit [Nm]";
  parameter Real Ts_ctrl = 0.01 "AUTOSAR runnable control sample period [s]";
  parameter Real V_dc = 800.0 "800V HV battery DC bus voltage [V]";
  parameter Real T_inv_max = 115.0 "SiC inverter junction temperature limit [degC]";
  parameter Real I_z = 2650.0 "Vehicle yaw inertia [kg*m2]";
  parameter Real m_veh = 2180.0 "Curb mass [kg]";
  parameter Real v_x = 22.0 "Longitudinal speed [m/s]";
  parameter Real l_f = 1.42 "CG to front axle [m]";
  parameter Real l_r = 1.53 "CG to rear axle [m]";
  parameter Real C_f = 95000.0 "Front axle cornering stiffness [N/rad]";
  parameter Real C_r = 105000.0 "Rear axle cornering stiffness [N/rad]";
  parameter Real track_w = 1.62 "Rear track width [m]";
  parameter Real r_wheel = 0.34 "Tire rolling radius [m]";
  parameter Real gear_ratio = 9.2 "Single-speed reduction gear ratio";
  parameter Real K_yaw = 420.0 "Yaw-rate feedback proportional gain [Nm*s/rad]";
  parameter Real C_th = 420.0 "Inverter heatsink thermal capacitance [J/K]";
  parameter Real G_th = 18.5 "Liquid-cooled cold-plate conductance [W/K]";
  parameter Real T_coolant = 35.0 "Glycol coolant inlet temperature [degC]";

  Real steer_cmd "Driver steering angle input [rad]";
  Real yaw_ref "Reference bicycle-model yaw rate [rad/s]";
  Real yaw_rate(start = 0.0) "Actual vehicle yaw rate [rad/s]";
  Real v_y(start = 0.0) "Lateral body velocity [m/s]";
  Real delta_tau "Left-right torque vectoring split [Nm]";
  Real tau_L "Left rear motor torque command [Nm]";
  Real tau_R "Right rear motor torque command [Nm]";
  Real M_tv "Direct yaw moment from torque vectoring [N*m]";
  Real F_yf "Front lateral tire force [N]";
  Real F_yr "Rear lateral tire force (split-mu reduction) [N]";
  Real mu_scale "Split-mu wet-ice surface factor";
  Real P_inv_loss "Dual SiC inverter switching + conduction loss [W]";
  Real T_inv(start = 42.0) "Inverter junction temperature [degC]";
equation
  steer_cmd = if time < 0.5 then 0.0 else if time < 2.5 then 0.045 * sin(3.14159 * (time - 0.5) / 2.0) else 0.0;
  mu_scale = if time > 1.2 and time < 3.2 then 0.55 else 1.0;
  yaw_ref = (v_x / (l_f + l_r)) * steer_cmd;
  delta_tau = K_yaw * (yaw_ref - yaw_rate);
  tau_L = max(-tau_max, min(tau_max, 0.45 * tau_max - delta_tau));
  tau_R = max(-tau_max, min(tau_max, 0.45 * tau_max + delta_tau));
  M_tv = ((tau_R - tau_L) * gear_ratio / r_wheel) * (0.5 * track_w);
  F_yf = C_f * mu_scale * (steer_cmd - (v_y + l_f * yaw_rate) / v_x);
  F_yr = C_r * mu_scale * (-(v_y - l_r * yaw_rate) / v_x);
  m_veh * (der(v_y) + v_x * yaw_rate) = F_yf + F_yr;
  I_z * der(yaw_rate) = l_f * F_yf - l_r * F_yr + M_tv;
  P_inv_loss = 420.0 + 0.0045 * (tau_L * tau_L + tau_R * tau_R) * (1.0 + 0.25 * (800.0 / V_dc));
  C_th * der(T_inv) = P_inv_loss - G_th * (T_inv - T_coolant);
  annotation(
    Diagram(coordinateSystem(preserveAspectRatio=false, extent={{-120,-90},{120,90}})),
    experiment(StartTime = 0.0, StopTime = 6.0, Interval = 0.02));
end EvTorqueVectoring;`;

export const EV_TORQUE_SYSML = `package EvTorqueVectoringSafety {
  private import ScalarValues::*;

  part def EvChassisSafetySystem {
    // @thread: maxTorqueNm <-> Modelica::EvTorqueVectoring.tau_max
    // @thread: maxTorqueNm <-> ev_chassis_fd.dbc::TorqueCmdL_max
    // @thread: maxTorqueNm <-> TorqueVectoringComposition.arxml::DC_TorqueCmd_max
    // @thread: canTorqueScale <-> ev_chassis_fd.dbc::TorqueCmdL_scale
    // @thread: canTorqueScale <-> TorqueVectoringComposition.arxml::CM_TorqueCmd_scale
    // @thread: canTorqueOffset <-> ev_chassis_fd.dbc::TorqueCmdL_offset
    // @thread: canTorqueOffset <-> TorqueVectoringComposition.arxml::CM_TorqueCmd_offset
    // @thread: canBitWidth <-> ev_chassis_fd.dbc::TorqueCmdL_bits
    // @thread: canBitWidth <-> TorqueVectoringComposition.arxml::ISig_TorqueCmdL_bits
    // @thread: controlPeriodS <-> TorqueVectoringComposition.arxml::TE_TV_10ms_period
    // @thread: controlPeriodS <-> Modelica::EvTorqueVectoring.Ts_ctrl
    attribute maxTorqueNm : Real = 450.0;
    attribute canTorqueScale : Real = 0.25;
    attribute canTorqueOffset : Real = -500.0;
    attribute canBitWidth : Real = 12.0;
    attribute controlPeriodS : Real = 0.01;
    attribute maxInverterTempC : Real = 98.5;
  }

  requirement def PeakTorqueEnvelopeReq {
    subject sys : EvChassisSafetySystem;
    require constraint { sys.maxTorqueNm <= 450.0 }
  }

  requirement def ControlLoopLatencyReq {
    subject sys : EvChassisSafetySystem;
    require constraint { sys.controlPeriodS <= 0.01 }
  }

  requirement def CanBitWidthParityReq {
    subject sys : EvChassisSafetySystem;
    require constraint { sys.canBitWidth >= 12.0 }
  }

  requirement def InverterThermalLimitReq {
    subject sys : EvChassisSafetySystem;
    require constraint { sys.maxInverterTempC <= 115.0 }
  }

  satisfy PeakTorqueEnvelopeReq by EvChassisSafetySystem;
  satisfy ControlLoopLatencyReq by EvChassisSafetySystem;
  satisfy CanBitWidthParityReq by EvChassisSafetySystem;
  satisfy InverterThermalLimitReq by EvChassisSafetySystem;
}`;

function buildEvNominalFiles(): GenericWorkspaceFile[] {
  return [
    {
      uri: "file:///sandbox/TorqueVectoringComposition.arxml",
      fileName: "TorqueVectoringComposition.arxml",
      content: EV_TORQUE_AUTOSAR,
      lang: "autosar",
    },
    {
      uri: "file:///sandbox/ev_chassis_fd.dbc",
      fileName: "ev_chassis_fd.dbc",
      content: EV_TORQUE_DBC,
      lang: "can-dbc",
    },
    {
      uri: "file:///sandbox/EvTorqueVectoring.mo",
      fileName: "EvTorqueVectoring.mo",
      content: EV_TORQUE_MODELICA,
      lang: "modelica",
    },
    {
      uri: "file:///sandbox/ev_torque_safety.sysml",
      fileName: "ev_torque_safety.sysml",
      content: EV_TORQUE_SYSML,
      lang: "sysml2",
    },
  ];
}

describe("800V EV Dual-Motor Torque Vectoring 4-File Digital Thread", () => {
  it("proves SAT with zero conflicts across AUTOSAR, CAN-FD DBC, Modelica, and SysML v2", () => {
    const res = evaluateGenericDigitalThread(buildEvNominalFiles());
    assert.strictEqual(
      res.isSat,
      true,
      `Expected SAT but got conflicts: ${res.conflicts.map((c) => c.explanation).join("; ")}`,
    );
    assert.strictEqual(res.conflicts.length, 0);
    assert.ok(res.variableLinks.length >= 11, `Expected >=11 variable links, got ${res.variableLinks.length}`);
    assert.ok(res.domains.includes("AUTOSAR"));
    assert.ok(res.domains.includes("CAN-DBC"));
    assert.ok(res.domains.includes("Modelica"));
    assert.ok(res.domains.includes("SysML2"));
  });

  it("detects BITVECTOR_DBC_OVERFLOW and cross-domain bit-width drift when TorqueCmdL is manually edited from 12 to 10 bits", () => {
    const files = buildEvNominalFiles();
    files[1] = { ...files[1]!, content: EV_TORQUE_DBC.replace("0|12@1+", "0|10@1+") };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(res.artifacts[1]!.diagnostics.some((d) => d.code === "BITVECTOR_DBC_OVERFLOW"));
    assert.ok(
      res.conflicts.some((c) => c.explanation.includes("TorqueCmdL_bits") || c.explanation.includes("canBitWidth")),
    );
  });

  it("detects cross-domain timing drift when AUTOSAR TE_TV_10ms PERIOD is edited from 0.01 to 0.025", () => {
    const files = buildEvNominalFiles();
    files[0] = {
      ...files[0]!,
      content: EV_TORQUE_AUTOSAR.replace(
        "<SHORT-NAME>TE_TV_10ms</SHORT-NAME>\n                  <START-ON-EVENT-REF>Run_TorqueVectoring_10ms</START-ON-EVENT-REF>\n                  <PERIOD>0.01</PERIOD>",
        "<SHORT-NAME>TE_TV_10ms</SHORT-NAME>\n                  <START-ON-EVENT-REF>Run_TorqueVectoring_10ms</START-ON-EVENT-REF>\n                  <PERIOD>0.025</PERIOD>",
      ),
    };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(
      res.conflicts.some(
        (c) => c.explanation.includes("TE_TV_10ms_period") || c.explanation.includes("controlPeriodS"),
      ),
    );
  });

  it("detects AUTOSAR_WCET_OVERRUN when MINIMUM-START-INTERVAL exceeds PERIOD", () => {
    const files = buildEvNominalFiles();
    files[0] = {
      ...files[0]!,
      content: EV_TORQUE_AUTOSAR.replace(
        "<MINIMUM-START-INTERVAL>0.002</MINIMUM-START-INTERVAL>",
        "<MINIMUM-START-INTERVAL>0.015</MINIMUM-START-INTERVAL>",
      ),
    };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(res.artifacts[0]!.diagnostics.some((d) => d.code === "AUTOSAR_WCET_OVERRUN"));
  });

  it("detects cross-domain torque envelope drift when Modelica tau_max is edited from 450.0 to 620.0", () => {
    const files = buildEvNominalFiles();
    files[2] = {
      ...files[2]!,
      content: EV_TORQUE_MODELICA.replace("parameter Real tau_max = 450.0", "parameter Real tau_max = 620.0"),
    };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(res.conflicts.some((c) => c.explanation.includes("tau_max") || c.explanation.includes("maxTorqueNm")));
  });

  it("detects CAN-FD scale drift when TorqueCmdL scaling is edited from (0.25,-500) to (0.5,-500)", () => {
    const files = buildEvNominalFiles();
    files[1] = { ...files[1]!, content: EV_TORQUE_DBC.replace("(0.25,-500)", "(0.5,-500)") };
    const res = evaluateGenericDigitalThread(files);
    assert.strictEqual(res.isSat, false);
    assert.ok(
      res.conflicts.some((c) => c.explanation.includes("TorqueCmdL_scale") || c.explanation.includes("canTorqueScale")),
    );
  });
});
