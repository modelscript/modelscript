// SPDX-License-Identifier: AGPL-3.0-or-later
// Auto-generated examples covering all 170 supported engineering languages & data formats.

import type { HeroExample } from "./constants";

export const EXTENDED_LANGUAGE_EXAMPLES: HeroExample[] = [
  {
    id: "acsl-example-1",
    title: "ACSL Example 1",
    category: "ACSL",
    lang: "acsl",
    description: "ACSL (.csl) starter model",
    code: "PROGRAM SPRING_MASS\n  ! Classic damped harmonic oscillator in ACSL\n  INITIAL\n    CONSTANT k = 4.0, c = 0.2, m = 1.0\n    CONSTANT x0 = 1.0, v0 = 0.0\n    INTEGER npts = 100\n    LOGICAL active = .TRUE.\n    ARRAY gains(3) = 1.0, 2.0, 3.0\n    TABLE ftab, 1, 3 / 0.0, 1.0, 2.0, 0.0, 1.0, 4.0 /\n    CINTERVAL cint = 0.05\n    MAXTERVAL maxt = 0.01\n    ALGORITHM ialg = 5\n  END\n\n  DYNAMIC\n    DERIVATIVE\n      DERIVT = a\n      a = (-k * x - c * v) / m\n      v = INTEG(a, v0)\n      x = INTEG(v, x0)\n      PROCEDURAL(energy = x, v)\n        energy = 0.5 * m * v**2 + 0.5 * k * x**2\n      END\n      SCHEDULE sample_ev .AT. 1.0\n    END\n\n    DISCRETE sample_ev\n      INTERVAL dt = 0.5\n      sampled_x = x\n    END\n\n    TERMT(t .GE. 5.0, 'Simulation complete')\n  END\n\n  TERMINAL\n    final_e = 0.5 * k * x**2\n  END\nEND",
  },
  {
    id: "acsl-example-2",
    title: "ACSL Example 2",
    category: "ACSL",
    lang: "acsl",
    description: "ACSL (.csl) starter model",
    code: "PROGRAM CONTINUATION_TEST\n  MACRO gain_block(y, u, k)\n    y = k * u\n  MACRO END\n  INITIAL\n    CONSTANT a = 1.0 $ CONSTANT b = 2.0\n  END\n  DYNAMIC\n    DERIVATIVE\n      xdot = -a * x &\n             - b\n      x = INTEG(xdot, 0.0)\n    END\n  END\nEND",
  },
  {
    id: "adams-example-1",
    title: "ADAMS Example 1",
    category: "ADAMS",
    lang: "adams",
    description: "ADAMS (.adm) starter model",
    code: "PART/1, GROUND\nPART/2, MASS = 5.0, IP = 0.2, 0.2, 0.3\nMARKER/1, PART = 1, QP = 0, 0, 0\nMARKER/2, PART = 2, QP = 0, 0, 0\nMARKER/3, PART = 2, QP = 1, 0.5, 0.25\nMARKER/4, PART = 1, QP = 1, 0, 0\nJOINT/1, REVOLUTE, I = 1, J = 2\nSPRINGDAMPER/1, TRANSLATIONAL, I = 3, J = 4, K = 2000.0, C = 100.0",
  },
  {
    id: "adams-example-2",
    title: "ADAMS Example 2",
    category: "ADAMS",
    lang: "adams",
    description: "ADAMS (.adm) starter model",
    code: "PART/1, GROUND\nPART/2, MASS = 4.0, IP = 0.1, 0.2, 0.3\nPART/3, MASS = 3.0, IP = 0.1, 0.1, 0.1\nMARKER/10, PART = 1, QP = 0, 0, 0\nMARKER/20, PART = 2, QP = 0.5, 0.2, 0.1\nMARKER/21, PART = 2, QP = 1.0, 0, 0\nMARKER/30, PART = 3, QP = 0, 0.3, 0\nJOINT/1, REVOLUTE, I = 10, J = 20\nJOINT/2, UNIVERSAL, I = 21, J = 30",
  },
  {
    id: "ampl-example-1",
    title: "AMPL Example 1",
    category: "AMPL",
    lang: "ampl",
    description: "AMPL (.mod) starter model",
    code: "# Transportation Problem\n    set ORIG;\n    set DEST;\n\n    param supply {ORIG} >= 0;\n    param demand {DEST} >= 0;\n    param cost {ORIG, DEST} >= 0;\n\n    var Trans {ORIG, DEST} >= 0;\n\n    minimize Total_Cost:\n      sum {i in ORIG, j in DEST} cost[i,j] * Trans[i,j];\n\n    subject to Supply {i in ORIG}:\n      sum {j in DEST} Trans[i,j] = supply[i];\n\n    subject to Demand {j in DEST}:\n      sum {i in ORIG} Trans[i,j] = demand[j];",
  },
  {
    id: "ampl-example-2",
    title: "AMPL Example 2",
    category: "AMPL",
    lang: "ampl",
    description: "AMPL (.mod) starter model",
    code: "set ORIG := GARY CLEV PITT ;\n    set DEST := FRA  DET  LAN ;\n\n    param supply :=\n      GARY 1400\n      CLEV 2600\n      PITT 2900 ;\n\n    param demand :=\n      FRA   900\n      DET  1200\n      LAN   600 ;\n\n    param cost :\n              FRA  DET  LAN :=\n      GARY     39   14   11\n      CLEV     27    9   12\n      PITT     24   14   17 ;",
  },
  {
    id: "antimony-example-1",
    title: "ANTIMONY Example 1",
    category: "ANTIMONY",
    lang: "antimony",
    description: "ANTIMONY (.ant) starter model",
    code: "model toggle_switch\n  species A = 10, B = 0;\n  J1: -> A; 1 / (1 + B^2);\n  J2: A -> ; 0.1 * A;\n  J3: -> B; 1 / (1 + A^2);\n  J4: B -> ; 0.1 * B;\nend",
  },
  {
    id: "antimony-example-2",
    title: "ANTIMONY Example 2",
    category: "ANTIMONY",
    lang: "antimony",
    description: "ANTIMONY (.ant) starter model",
    code: "model michaelis_menten\n  species S = 100, P = 0;\n  parameter Vmax = 5.0, Km = 10.0;\n  R1: S -> P; Vmax * S / (Km + S);\nend",
  },
  {
    id: "apdl-example-1",
    title: "ANSYS APDL Example 1",
    category: "ANSYS APDL",
    lang: "apdl",
    description: "ANSYS APDL (.apdl) starter model",
    code: "! Cantilever beam model\n/TITLE, Cantilever Beam Test\n/UNITS, SI\n/PREP7\nET, 1, BEAM188 ! 3D beam element\nMP, EX, 1, 210e9 $ MP, PRXY, 1, 0.3\nSECTYPE, 1, BEAM, RECT\nSECDATA, 0.05, 0.10\nK, 1, 0, 0, 0\nK, 2, 2.0, 0, 0\nL, 1, 2\nESIZE, , 4\nLMESH, ALL\nFINISH\n/SOLU\nANTYPE, STATIC\nD, 1, ALL, 0\nF, 5, FY, -1000\nSOLVE\nFINISH\n/POST1\nPRNSOL, U, COMP\nFINISH",
  },
  {
    id: "apdl-example-2",
    title: "ANSYS APDL Example 2",
    category: "ANSYS APDL",
    lang: "apdl",
    description: "ANSYS APDL (.apdl) starter model",
    code: "*SET, NSEG, 5\nL = 2.0\nDX = L / NSEG\n*DIM, XCOORD, ARRAY, NSEG\n/PREP7\nET, 1, LINK180\nMP, EX, 1, 200e9\nR, 1, 1e-4\n*DO, I, 1, NSEG + 1, 1\n  N, I, (I - 1) * DX, 0, 0\n  *IF, I, LE, NSEG, THEN\n    XCOORD(I) = (I - 1) * DX\n  *ELSE\n    LAST_NODE = I\n  *ENDIF\n*ENDDO\n*DO, I, 1, NSEG, 1\n  E, I, I + 1\n*ENDDO\n*GET, NCNT, NODE, 0, COUNT\n*GET, ECNT, ELEM, 0, COUNT\nFINISH",
  },
  {
    id: "apt-example-1",
    title: "3-Axis Pocket & Island Milling Path",
    category: "APT",
    lang: "apt",
    description: "APT (.apt) multi-pass 3-axis pocket and circular island starter model",
    code: "PARTNO / SENSOR_HOUSING_POCKET\nMACHIN / MILL, 1\nUNITS / MM\nCUTTER / 10.0, 1.0\nSPINDL / 8500, CLW\nFEDRAT / 650.0\nFROM / -60.0, -40.0, 25.0\nRAPID\nGOTO / -40.0, -25.0, 5.0\nGOTO / -40.0, -25.0, -5.0\nGOTO / 40.0, -25.0, -5.0\nGOTO / 40.0, 25.0, -5.0\nGOTO / -40.0, 25.0, -5.0\nGOTO / -40.0, -25.0, -5.0\nGOTO / -28.0, -14.0, -5.0\nGOTO / 28.0, -14.0, -5.0\nGOTO / 28.0, 14.0, -5.0\nGOTO / -28.0, 14.0, -5.0\nGOTO / -28.0, -14.0, -5.0\nRAPID\nGOTO / -40.0, -25.0, 5.0\nGOTO / -40.0, -25.0, -10.0\nGOTO / 40.0, -25.0, -10.0\nGOTO / 40.0, 25.0, -10.0\nGOTO / -40.0, 25.0, -10.0\nGOTO / -40.0, -25.0, -10.0\nRAPID\nGOTO / -60.0, -40.0, 25.0\nFINI",
  },
  {
    id: "apt-example-2",
    title: "Circular Flange Contour",
    category: "APT",
    lang: "apt",
    description: "APT (.apt) starter model",
    code: "PARTNO / FLANGE_CONTOUR\nUNITS / MM\nCUTTER / 6.0\nP1 = POINT / 50.0, 50.0, 0.0\nC1 = CIRCLE / CENTER, P1, RADIUS, 25.0\nFROM / 0.0, 0.0, 25.0\nFEDRAT / 250.0\nGOTO / 75.0, 50.0, -2.0\nINDIRV / 0.0, 1.0, 0.0\nTLON, GOFWD / C1, ON, 100.0\nFINI",
  },
  {
    id: "arinc429-example-1",
    title: "ARINC 429 Example 1",
    category: "ARINC 429",
    lang: "arinc429",
    description: "ARINC 429 (.a429) starter model",
    code: "BUS BAD_BUS\nRATE TURBO\nFRAME 0.1 WORD NOTHEX\nUNKNOWN_DIRECTIVE 123",
  },
  {
    id: "arinc429-example-2",
    title: "ARINC 429 Example 2",
    category: "ARINC 429",
    lang: "arinc429",
    description: "ARINC 429 (.a429) starter model",
    code: "BUS LOW_BENCH\nRATE LOW\nLABEL 203 ALTITUDE ENCODING BNR RATE 20\nLABEL 205 MACH ENCODING BNR RATE 20\nLABEL 206 AIRSPEED ENCODING BNR RATE 20\nLABEL 314 HEADING ENCODING BNR RATE 25\nLABEL 324 PITCH ENCODING BNR RATE 50\nLABEL 325 ROLL ENCODING BNR RATE 50",
  },
  {
    id: "asm-example-1",
    title: "ASM Example 1",
    category: "ASM",
    lang: "asm",
    description: "ASM (.asm) starter model",
    code: "plant Benchmark_BSM1 {\n  model: ASM1;\n\n  influent {\n    flow: 18446.0 m3/day;\n    S_S: 69.5;\n    S_I: 30.0;\n    X_I: 51.2;\n    X_S: 202.32;\n    X_BH: 28.17;\n    S_NH: 31.56;\n    S_NO: 0.0;\n    S_ND: 6.95;\n    X_ND: 10.59;\n    S_ALK: 7.0;\n  }\n\n  recycle {\n    internal_ratio: 3.0;\n    sludge_ratio: 1.0;\n    waste_flow: 385.0 m3/day;\n  }\n\n  bioreactor ANOXIC_1 {\n    type: Anoxic;\n    volume: 1000.0 m3;\n    kla: 0.0;\n  }\n\n  bioreactor ANOXIC_2 {\n    type: Anoxic;\n    volume: 1000.0 m3;\n    kla: 0.0;\n  }\n\n  bioreactor AEROBIC_3 {\n    type: Aerobic;\n    volume: 1333.0 m3;\n    kla: 240.0;\n    do_target: 2.0;\n  }\n\n  bioreactor AEROBIC_4 {\n    type: Aerobic;\n    volume: 1333.0 m3;\n    kla: 240.0;\n    do_target: 2.0;\n  }\n\n  bioreactor AEROBIC_5 {\n    type: Aerobic;\n    volume: 1333.0 m3;\n    kla: 84.0;\n    do_target: 2.0;\n  }\n\n  clarifier SECONDARY_CLARIFIER {\n    area: 1500.0 m2;\n    depth: 4.0 m;\n    layers: 10;\n    feed_layer: 5;\n  }\n}",
  },
  {
    id: "asm-example-2",
    title: "ASM Example 2",
    category: "ASM",
    lang: "asm",
    description: "ASM (.asm) starter model",
    code: "plant BSM1_Plant {\n  model: ASM1;\n  influent {\n    flow: 18446.0 m3/day;\n    S_S: 69.5;\n    S_NH: 31.56;\n    X_BH: 28.17;\n  }\n  recycle {\n    internal_ratio: 3.0;\n    sludge_ratio: 1.0;\n    waste_flow: 385.0 m3/day;\n  }\n  bioreactor TANK1 {\n    type: Anoxic;\n    volume: 1000.0 m3;\n  }\n  bioreactor TANK2 {\n    type: Aerobic;\n    volume: 1333.0 m3;\n    kla: 240.0;\n  }\n  clarifier CLARIFIER1 {\n    area: 1500.0 m2;\n    depth: 4.0 m;\n    layers: 10;\n    feed_layer: 5;\n  }\n}",
  },
  {
    id: "asn1-example-1",
    title: "ASN.1 Example 1",
    category: "ASN.1",
    lang: "asn1",
    description: "ASN.1 (.asn) starter model",
    code: "-- RFC 1157 inspired SNMPv1 subset\nSNMPv1-Demo { iso(1) org(3) dod(6) internet(1) mgmt(2) }\nDEFINITIONS IMPLICIT TAGS ::= BEGIN\n\nEXPORTS Message, PDUs;\nIMPORTS ObjectName FROM RFC1155-SMI;\n\nMessage ::= SEQUENCE {\n  version INTEGER { version-1(0) },\n  community OCTET STRING (SIZE (1..64)),\n  data PDUs\n}\n\nPDUs ::= CHOICE {\n  get-request [0] GetRequest-PDU,\n  get-response [2] GetResponse-PDU\n}\n\nGetRequest-PDU ::= SEQUENCE {\n  request-id INTEGER (-2147483648..2147483647),\n  error-status ENUMERATED { noError(0), tooBig(1), noSuchName(2) },\n  error-index INTEGER (0..255) DEFAULT 0,\n  variable-bindings SEQUENCE (SIZE (0..16)) OF VarBind OPTIONAL\n}\n\nGetResponse-PDU ::= GetRequest-PDU\n\nVarBind ::= SEQUENCE {\n  name OBJECT IDENTIFIER,\n  value UTF8String\n}\n\nrsaEncryption OBJECT IDENTIFIER ::= { 1 2 840 113549 1 1 1 }\n\nEND",
  },
  {
    id: "asn1-example-2",
    title: "ASN.1 Example 2",
    category: "ASN.1",
    lang: "asn1",
    description: "ASN.1 (.asn) starter model",
    code: "Telemetry DEFINITIONS AUTOMATIC TAGS ::= BEGIN\n\nPacket ::= SET {\n  flags BIT STRING { ack(0), syn(1), fin(2) } (SIZE (8)),\n  temp REAL,\n  empty NULL,\n  label PrintableString (SIZE (1..32)),\n  ascii IA5String,\n  tags SET OF INTEGER (0..100)\n}\n\nEND",
  },
  {
    id: "aspen-example-1",
    title: "ASPEN Example 1",
    category: "ASPEN",
    lang: "aspen",
    description: "ASPEN (.in) starter model",
    code: "TITLE 'AMMONIA SYNTHESIS SEPARATOR'\nIN-UNITS MET\nDEF-STREAMS CONV ALL\n\nCOMPONENTS\n    NITROGEN  N2\n    HYDROGEN  H2\n    AMMONIA   NH3\n\nPROPERTIES PENG-ROB\n\nFLOWSHEET\n    BLOCK COOLER1  IN=HOTGAS OUT=COOLEDGAS\n    BLOCK CHILLER  IN=COOLEDGAS OUT=UNREACTED LIQAMMONIA\n    BLOCK PUMP_NH3 IN=LIQAMMONIA OUT=STORED_NH3\n\nSTREAM HOTGAS\n    SUBSTREAM MIXED TEMP=450.0 PRES=150.0 MOLE-FLOW=500.0\n    MOLE-FRAC NITROGEN 0.25 / HYDROGEN 0.70 / AMMONIA 0.05\n\nBLOCK COOLER1 HEATER\n    PARAM TEMP=35.0 PRES=148.0\n\nBLOCK CHILLER FLASH2\n    PARAM TEMP=-20.0 PRES=145.0\n\nBLOCK PUMP_NH3 PUMP\n    PARAM PRES=160.0",
  },
  {
    id: "aspen-example-2",
    title: "ASPEN Example 2",
    category: "ASPEN",
    lang: "aspen",
    description: "ASPEN (.in) starter model",
    code: "TITLE 'AMMONIA FLASH SYSTEM'\nIN-UNITS MET\nDEF-STREAMS CONV ALL\n\nCOMPONENTS\n    AMMONIA NH3\n    WATER   H2O\n\nFLOWSHEET\n    BLOCK FLASH1 IN=FEED OUT=VAP LIQ\n\nPROPERTIES NRTL\n\nSTREAM FEED\n    SUBSTREAM MIXED TEMP=45.0 PRES=2.0 MOLE-FLOW=80.0\n    MOLE-FRAC AMMONIA 0.6 / WATER 0.4\n\nBLOCK FLASH1 FLASH2\n    PARAM TEMP=55.0 PRES=1.5",
  },
  {
    id: "atopile-example-1",
    title: "ATOPILE Example 1",
    category: "ATOPILE",
    lang: "atopile",
    description: "ATOPILE (.ato) starter model",
    code: 'from "generics/resistors.ato" import Resistor\n\nmodule VoltageDivider:\n    signal v_in\n    signal v_out\n    signal gnd\n\n    r_top = new Resistor\n    r_bot = new Resistor\n    r_top.resistance = 10kohm +/- 1%\n    r_bot.resistance = 10kohm +/- 1%\n\n    v_in ~> r_top ~> v_out\n    v_out ~> r_bot ~> gnd\n\n    assert r_top.resistance within 9.5kohm to 10.5kohm',
  },
  {
    id: "atopile-example-2",
    title: "ATOPILE Example 2",
    category: "ATOPILE",
    lang: "atopile",
    description: "ATOPILE (.ato) starter model",
    code: "module RCLowPass:\n    signal vin\n    signal vout\n    signal gnd\n\n    v1 = new VoltageSource\n    r1 = new Resistor\n    c1 = new Capacitor\n    v1.voltage = 5V\n    r1.resistance = 1kohm\n    c1.capacitance = 100nF\n\n    v1.p1 ~ vin\n    v1.p2 ~ gnd\n    vin ~> r1 ~> vout\n    vout ~> c1 ~> gnd",
  },
  {
    id: "atp-example-1",
    title: "ATP Example 1",
    category: "ATP",
    lang: "atp",
    description: "ATP (.atp) starter model",
    code: "BEGIN NEW DATA CASE\nC 500kV Substation Capacitor Switching Case\n  1.0E-5  0.05\n/BRANCH\nBUS500  BUS230  2.5000  45.0000  0.0500\nBUS230  GND     0.5000  0.0000   12.5000\nBLANK RECORD\n/SWITCH\nBUS500  CAP_BUS 0.010000    0.040000\nBLANK RECORD\n/SOURCE\n14 BUS500  408248.00   60.00    0.00\nBLANK RECORD\n/OUTPUT\nBUS500 BUS230 CAP_BUS\nBLANK RECORD",
  },
  {
    id: "atp-example-2",
    title: "ATP Example 2",
    category: "ATP",
    lang: "atp",
    description: "ATP (.atp) starter model",
    code: "BEGIN NEW DATA CASE\nC 138kV Substation Breaker Case\n  1.0E-5  0.02\n/BRANCH\nBUS1  BUS2  1.00  10.00  0.10\nBLANK RECORD\n/SWITCH\nBUS2  LOAD  0.005  0.015\nBLANK RECORD\n/SOURCE\n14 BUS1  112676.0  60.0  0.0\nBLANK RECORD\n/OUTPUT\nBUS1 BUS2 LOAD\nBLANK RECORD",
  },
  {
    id: "automationml-example-1",
    title: "AUTOMATIONML Example 1",
    category: "AUTOMATIONML",
    lang: "automationml",
    description: "AUTOMATIONML (.aml) starter model",
    code: '<CAEXFile FileName="cell.aml" SchemaVersion="2.15">\n  <InstanceHierarchy Name="AssemblyCell">\n    <InternalElement Name="RobotArm1" ID="r1" />\n    <InternalElement Name="Conveyor1" ID="c1" />\n  </InstanceHierarchy>\n</CAEXFile>',
  },
  {
    id: "automationml-example-2",
    title: "AUTOMATIONML Example 2",
    category: "AUTOMATIONML",
    lang: "automationml",
    description: "AUTOMATIONML (.aml) starter model",
    code: ',\n              roleClass: "AutomationMLBaseRoleClassLib/Resource",\n            },\n          }),\n        },\n        {\n          ruleName: "AmlExternalInterfaceToModelicaPort",\n          sourceLang: "automationml",\n          targetLang: "modelica",\n          makeSource: (i) => ({\n            kind: "ExternalInterface",\n            name:',
  },
  {
    id: "autosar-example-1",
    title: "AUTOSAR Example 1",
    category: "AUTOSAR",
    lang: "autosar",
    description: "AUTOSAR (.arxml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<AUTOSAR>\n  <AR-PACKAGES>\n    <AR-PACKAGE>\n      <SHORT-NAME>Sys</SHORT-NAME>\n      <ELEMENTS>\n        <APPLICATION-SW-COMPONENT-TYPE>\n          <SHORT-NAME>BrakeController</SHORT-NAME>\n          <PORTS>\n            <R-PORT-PROTOTYPE>\n              <SHORT-NAME>PressureIn</SHORT-NAME>\n              <REQUIRED-INTERFACE-TREF>/Sys/PressureIf</REQUIRED-INTERFACE-TREF>\n            </R-PORT-PROTOTYPE>\n          </PORTS>\n        </APPLICATION-SW-COMPONENT-TYPE>\n\n        <COMPOSITION-SW-COMPONENT-TYPE>\n          <SHORT-NAME>ChassisComposition</SHORT-NAME>\n          <COMPONENTS>\n            <SW-COMPONENT-PROTOTYPE>\n              <SHORT-NAME>Brake</SHORT-NAME>\n              <TYPE-TREF>/Sys/BrakeController</TYPE-TREF>\n            </SW-COMPONENT-PROTOTYPE>\n          </COMPONENTS>\n        </COMPOSITION-SW-COMPONENT-TYPE>\n      </ELEMENTS>\n    </AR-PACKAGE>\n  </AR-PACKAGES>\n</AUTOSAR>',
  },
  {
    id: "autosar-example-2",
    title: "AUTOSAR Example 2",
    category: "AUTOSAR",
    lang: "autosar",
    description: "AUTOSAR (.arxml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<AUTOSAR>\n  <AR-PACKAGES>\n    <AR-PACKAGE>\n      <SHORT-NAME>Sys</SHORT-NAME>\n      <ELEMENTS>\n        <APPLICATION-SW-COMPONENT-TYPE>\n          <SHORT-NAME>SlowSWC</SHORT-NAME>\n          <INTERNAL-BEHAVIORS>\n            <SWC-INTERNAL-BEHAVIOR>\n              <SHORT-NAME>Slow_IB</SHORT-NAME>\n              <RUNNABLES>\n                <RUNNABLE-ENTITY>\n                  <SHORT-NAME>RE_HeavyCompute</SHORT-NAME>\n                  <EXECUTION-TIME-WCET>0.025</EXECUTION-TIME-WCET>\n                </RUNNABLE-ENTITY>\n              </RUNNABLES>\n              <EVENTS>\n                <TIMING-EVENT>\n                  <SHORT-NAME>TE_10ms</SHORT-NAME>\n                  <START-ON-EVENT-REF>RE_HeavyCompute</START-ON-EVENT-REF>\n                  <PERIOD>0.010</PERIOD>\n                </TIMING-EVENT>\n              </EVENTS>\n            </SWC-INTERNAL-BEHAVIOR>\n          </INTERNAL-BEHAVIORS>\n        </APPLICATION-SW-COMPONENT-TYPE>\n      </ELEMENTS>\n    </AR-PACKAGE>\n  </AR-PACKAGES>\n</AUTOSAR>',
  },
  {
    id: "bngl-example-1",
    title: "BNGL Example 1",
    category: "BNGL",
    lang: "bngl",
    description: "BNGL (.bngl) starter model",
    code: 'begin model SimpleSignaling\nbegin parameters\n  k_on 0.05\n  k_off 0.01\n  R_tot 50.0\n  L_tot 25.0\nend parameters\n\nbegin compartments\n  cell 3 1.0\nend compartments\n\nbegin molecule types\n  Ligand(r)\n  Receptor(l,s~U~P)\nend molecule types\n\nbegin seed species\n  Ligand(r) L_tot\n  Receptor(l,s~U) R_tot\nend seed species\n\nbegin observables\n  Molecules FreeReceptor Receptor(l)\n  Molecules BoundComplex Receptor(l!1).Ligand(r!1)\n  Species ActiveP Receptor(s~P)\nend observables\n\nbegin reaction rules\n  Binding: Ligand(r) + Receptor(l) <-> Ligand(r!1).Receptor(l!1) k_on, k_off\nend reaction rules\nend model\n\nsimulate({method=>"ode",t_end=>50,n_steps=>100})',
  },
  {
    id: "bngl-example-2",
    title: "BNGL Example 2",
    category: "BNGL",
    lang: "bngl",
    description: "BNGL (.bngl) starter model",
    code: "begin model BimolecularBinding\nbegin parameters\n  A0 50.0\n  B0 30.0\n  k_f 0.02\n  k_r 0.01\nend parameters\n\nbegin compartments\n  cell 3 1.0\nend compartments\n\nbegin molecule types\n  A(b)\n  B(a)\nend molecule types\n\nbegin seed species\n  A(b) A0\n  B(a) B0\nend seed species\n\nbegin observables\n  Molecules FreeA A(b)\n  Molecules Dimer A(b!1).B(a!1)\nend observables\n\nbegin reaction rules\n  Bind: A(b) + B(a) <-> A(b!1).B(a!1) k_f, k_r\nend reaction rules\nend model",
  },
  {
    id: "bufr-example-1",
    title: "WMO BUFR Example 1",
    category: "WMO BUFR",
    lang: "bufr",
    description: "WMO BUFR (.bufr) starter model",
    code: "# WMO BUFR Edition 4 SYNOP Surface Report\nBUFR EDITION 4 NAME OAKLAND_SYNOP\nSECTION 0\n  LENGTH = 0\nSECTION 1\n  MASTER_TABLE = 0\n  CENTRE = 7\n  SUBCENTRE = 0\n  CATEGORY = 0\n  VERSION = 38\n  YEAR = 2026\n  MONTH = 6\n  DAY = 15\n  HOUR = 12\n  MINUTE = 0\n  SECOND = 0\nSECTION 3\n  SUBSETS = 1\n  OBSERVED = true\n  COMPRESSED = false\n  DESCRIPTORS:\n    3-07-080\nSECTION 4\n  SUBSET 1:\n    0-01-001 = 72\n    0-01-002 = 493\n    0-04-001 = 2026\n    0-04-002 = 6\n    0-04-003 = 15\n    0-04-004 = 12\n    0-04-005 = 0\n    0-05-001 = 37.75000\n    0-06-001 = -122.22000\n    0-07-001 = 3\n    0-10-004 = 101320\n    0-10-051 = 101350\n    0-12-101 = 291.15\n    0-12-103 = 285.15\n    0-13-003 = 68\n    0-11-001 = 270\n    0-11-002 = 6.5\n    0-13-011 = 0.0\nSECTION 5\n7777",
  },
  {
    id: "bufr-example-2",
    title: "WMO BUFR Example 2",
    category: "WMO BUFR",
    lang: "bufr",
    description: "WMO BUFR (.bufr) starter model",
    code: 'BUFR EDITION 4\nTABLE_B\n  0-12-200 name="Custom Soil Temp" unit="K" scale=2 ref=0 width=16\nTABLE_D\n  3-20-001 = [0-01-001, 0-12-200] "Soil station sequence"\nSECTION 3\n  SUBSETS = 1\n  3-20-001\nSECTION 4\n  SUBSET 1:\n    0-01-001 = 72\n    0-12-200 = 289.45\n7777',
  },
  {
    id: "c-example-1",
    title: "C Example 1",
    category: "C",
    lang: "c",
    description: "C (.c) starter model",
    code: "typedef struct {\n  double kp;\n  double ki;\n  double kd;\n} PidParams;\n\ndouble compute_pid(double error, double dt, PidParams* p) {\n  double output = 0.0;\n  output = error * p->kp;\n  if (output > 100.0) {\n    output = 100.0;\n  } else if (output < -100.0) {\n    output = -100.0;\n  }\n  for (int i = 0; i < 5; i++) {\n    output += 0.1;\n  }\n  return output;\n}",
  },
  {
    id: "c-example-2",
    title: "C Example 2",
    category: "C",
    lang: "c",
    description: "C (.c) starter model",
    code: "double eval_chained(Node* p, int i, int j) {\n  double a = arr[i].field;\n  double b = p->next->val;\n  double c = matrix[i][j];\n  p->items[i].count++;\n  return a + b + c;\n}",
  },
  {
    id: "c37118-example-1",
    title: "C37118 Example 1",
    category: "C37118",
    lang: "c37118",
    description: "C37118 (.c37118) starter model",
    code: "pmu Sub_East_PMU idcode=101 fnom=60 rate=30\nphasor VA_1 V format=polar scale=1.0 mag=138000 ang=0.0\nphasor IA_1 I format=polar scale=1.0 mag=420 ang=-12.5\nanalog P_MW units=MW scale=1.0 init=100.4\ndigital BRK_52A\nframe 2026-11-17T20:00:00.000Z 60.002 -0.01",
  },
  {
    id: "c37118-example-2",
    title: "C37118 Example 2",
    category: "C37118",
    lang: "c37118",
    description: "C37118 (.c37118) starter model",
    code: "pmu PMU_A idcode=1 fnom=60 rate=30\nphasor VA V mag=138000 ang=0\nphasor IA I mag=400 ang=-10\nanalog P_MW units=MW init=95.0",
  },
  {
    id: "cantera-example-1",
    title: "CANTERA Example 1",
    category: "CANTERA",
    lang: "cantera",
    description: "CANTERA (.yaml) starter model",
    code: "description: Gri-Mech 3.0 combustion mechanism\nphases:\n  - name: gas\n    elements: [O, H, C, N, Ar]\n    species: [H2, H, O, O2, OH, H2O, CH4, CO, CO2]\n    thermo: ideal-gas\nreactions:\n  - equation: 2 O + M <=> O2 + M\n    rate-constant: {A: 1.2e+17, b: -1.0, Ea: 0.0}",
  },
  {
    id: "cantera-example-2",
    title: "CANTERA Example 2",
    category: "CANTERA",
    lang: "cantera",
    description: "CANTERA (.yaml) starter model",
    code: "description: Gri-Mech mini\nelements: [H, O]\nspecies:\n  - name: H2\n    composition: {H: 2}\n    thermo:\n      model: NASA7\n      temperature-ranges: [200.0, 1000.0, 3500.0]\n      data:\n        - [3.29, 8.24e-4, -8.14e-7, -9.47e-11, 4.13e-13, -1.01e3, -3.29]\n        - [2.93, 8.26e-4, -1.46e-7, 1.54e-11, -6.88e-16, -8.13e2, -1.02]\n  - name: O2\n    composition: {O: 2}\n  - name: H2O\n    composition: {H: 2, O: 1}\nreactions:\n  - equation: 2 H2 + O2 <=> 2 H2O\n    rate-constant: {A: 1.2e+17, b: -1.0, Ea: 0.0}",
  },
  {
    id: "ccsds-example-1",
    title: "CCSDS Example 1",
    category: "CCSDS",
    lang: "ccsds",
    description: "CCSDS (.oem) starter model",
    code: "CCSDS_OEM_VERS = 2.0\nCREATION_DATE = 2026-10-26T00:00:00.000\nORIGINATOR = NASA_JPL\n\nMETA_START\nOBJECT_NAME = ISS_ZARYA\nOBJECT_ID = 1998-067A\nCENTER_NAME = EARTH\nREF_FRAME = EME2000\nTIME_SYSTEM = UTC\nSTART_TIME = 2026-10-26T00:00:00.000\nSTOP_TIME = 2026-10-26T00:02:00.000\nMETA_STOP\n\nDATA_START\n2026-10-26T00:00:00.000 6678.137 0.0 0.0 0.0 7.726 0.0\n2026-10-26T00:01:00.000 6673.820 463.56 0.0 -0.536 7.708 0.0\n2026-10-26T00:02:00.000 6660.890 926.12 0.0 -1.071 7.652 0.0\nDATA_STOP",
  },
  {
    id: "ccsds-example-2",
    title: "CCSDS Example 2",
    category: "CCSDS",
    lang: "ccsds",
    description: "CCSDS (.oem) starter model",
    code: "CCSDS_OPM_VERS = 2.0\nCREATION_DATE = 2026-10-26T00:00:00.000\nORIGINATOR = ESA_ESOC\n\nOBJECT_NAME = SENTINEL_1A\nOBJECT_ID = 2014-016A\nREF_FRAME = GCRF\nTIME_SYSTEM = UTC\n\nEPOCH = 2026-10-26T12:00:00.000\nX = 7071.0\nY = 0.0\nZ = 0.0\nX_DOT = 0.0\nY_DOT = 5.311\nZ_DOT = 5.311\n\nSEMI_MAJOR_AXIS = 7071.0\nECCENTRICITY = 0.0001\nINCLINATION = 98.18\nRA_OF_ASC_NODE = 45.0\nARG_OF_PERICENTER = 90.0\nTRUE_ANOMALY = 0.0\n\nMASS = 2157.0\nSOLAR_RAD_AREA = 12.0\nSOLAR_RAD_COEFF = 1.3\nDRAG_AREA = 8.5\nDRAG_COEFF = 2.2",
  },
  {
    id: "cea-example-1",
    title: "NASA CEA Example 1",
    category: "NASA CEA",
    lang: "cea",
    description: "NASA CEA (.cea) starter model",
    code: "# SSME-class LOX/LH2 rocket deck\n! NASA RP-1311 reference example\nproblem case=SSME_LOX_LH2 rocket equilibrium\n  p,bar=200 o/f=6.0 supar=77.5\nreactants\n  fuel=H2(L) wt%=100 t(k)=20.27\n  oxid=O2(L) wt%=100 t(k)=90.17\noutput siunits short trace=1e-5\nend",
  },
  {
    id: "cea-example-2",
    title: "NASA CEA Example 2",
    category: "NASA CEA",
    lang: "cea",
    description: "NASA CEA (.cea) starter model",
    code: "problem tp frozen p,atm=1,10 t,k=3000 phi=1.0 pi/pe=10,50 subar=2.0\nreactants\n  fuel=CH4 moles=1 t(k)=298.15\n  oxid=O2 moles=2 t(k)=298.15\nonly H2O CO2 CO H2 O2 OH H O\nomit NO\ninsert N2\noutput calories\nend",
  },
  {
    id: "cellml-example-1",
    title: "CELLML Example 1",
    category: "CELLML",
    lang: "cellml",
    description: "CELLML (.cellml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<model name="cellml2_gate" xmlns="http://www.cellml.org/cellml/2.0#">\n  <component name="gate">\n    <variable name="V" units="millivolt" initial_value="-65.0"/>\n    <variable name="alpha" units="per_millisecond"/>\n    <variable name="beta" units="per_millisecond"/>\n    <math xmlns="http://www.w3.org/1998/Math/MathML">\n      <apply>\n        <eq/>\n        <ci>alpha</ci>\n        <apply>\n          <divide/>\n          <apply><power/><ci>V</ci><cn>2</cn></apply>\n          <apply><plus/><apply><exp/><ci>V</ci></apply><apply><ln/><cn>2.71828</cn></apply></apply>\n        </apply>\n      </apply>\n    </math>\n    <equation formula="beta = 0.125 * exp(-V / 80.0)"/>\n  </component>\n  <encapsulation>\n    <component_ref component="gate"/>\n  </encapsulation>\n</model>',
  },
  {
    id: "cellml-example-2",
    title: "CELLML Example 2",
    category: "CELLML",
    lang: "cellml",
    description: "CELLML (.cellml) starter model",
    code: ',\n            },\n          }),\n        },\n        {\n          ruleName: "CellmlVariableToModelicaVar",\n          sourceLang: "cellml",\n          targetLang: "modelica",\n          perturbTargetProp: "start",\n          makeSource: (i, rand) => ({\n            kind: "CellmlVariable",\n            name:',
  },
  {
    id: "cfd-example-2",
    title: "CFD Example 1",
    category: "CFD",
    lang: "cfd",
    description: "CFD (.cfd) starter model",
    code: "%\n% SU2 Aerodynamic Configuration Deck: ONERA M6 Wing\n%\nPHYSICAL_PROBLEM= NAVIER_STOKES\nMATH_PROBLEM= EULER\nKIND_TURB_MODEL= NONE\nREYNOLDS_NUMBER= 11.72E6\nMACH_NUMBER= 0.8395\nAOA= 3.06\nREF_AREA= 0.753\nREF_LENGTH= 0.646\nMESH_FILENAME= oneraM6.su2\n%\n% Boundary Conditions\nMARKER_EULER= ( wing )\nMARKER_FAR= ( farfield )\nMARKER_INLET= ( inlet, 101325.0, 288.15, 1.0, 0.0, 0.0 )\nMARKER_OUTLET= ( outlet, 101325.0 )",
  },
  {
    id: "cfd-example-3",
    title: "CFD Example 2",
    category: "CFD",
    lang: "cfd",
    description: "CFD (.cfd) starter model",
    code: "%\n% Invalid SU2 configuration for pre-flight testing\n%\nPHYSICAL_PROBLEM= EULER\nMACH_NUMBER= -0.5\nREYNOLDS_NUMBER= -1000\nREF_AREA= -2.5\nCFL_NUMBER= 150.0\nMESH_FILENAME= none",
  },
  {
    id: "cgmes-example-1",
    title: "CGMES Example 1",
    category: "CGMES",
    lang: "cgmes",
    description: "CGMES (.cgmes) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"\n         xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#">\n  <cim:SynchronousMachine rdf:about="#_gen1">\n    <cim:RotatingMachine.p>120.0</cim:RotatingMachine.p>\n    <cim:RotatingMachine.q>25.0</cim:RotatingMachine.q>\n  </cim:SynchronousMachine>\n</rdf:RDF>',
  },
  {
    id: "cgmes-example-2",
    title: "CGMES Example 2",
    category: "CGMES",
    lang: "cgmes",
    description: "CGMES (.cgmes) starter model",
    code: '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#">\n  <cim:BaseVoltage rdf:ID="_BV230"><cim:BaseVoltage.nominalVoltage>230</cim:BaseVoltage.nominalVoltage></cim:BaseVoltage>\n  <cim:ACLineSegment rdf:ID="_L1"><cim:IdentifiedObject.name>Line_1_2</cim:IdentifiedObject.name><cim:ACLineSegment.r>0.02</cim:ACLineSegment.r><cim:ACLineSegment.x>0.12</cim:ACLineSegment.x></cim:ACLineSegment>\n</rdf:RDF>',
  },
  {
    id: "chemkin-example-1",
    title: "CHEMKIN Example 1",
    category: "CHEMKIN",
    lang: "chemkin",
    description: "CHEMKIN (.inp) starter model",
    code: "! Sandia CHEMKIN H2/O2 sample mechanism\nELEMENTS\n  H O N AR/39.948/\nEND\n\nSPECIES\n  H2 O2 H2O OH H O HO2 N2\nEND\n\nTHERMO ALL\n   300.000  1000.000  5000.000\nH2O               L 8/89H   2O   1    0    0G   200.000  3500.000  1000.000    1\n 3.03399249E+00 2.17691804E-03-1.64072518E-07-9.70419870E-11 1.68200992E-14    2\n-3.00042971E+04 4.96677010E+00 4.19864056E+00-2.03643410E-03 6.52040211E-06    3\n-5.48797062E-09 1.77197817E-12-3.02937267E+04-8.49032208E-01                   4\nEND\n\nREACTIONS KCAL/MOLE MOLES\n  ! Chain branching\n  H + O2 <=> O + OH                 1.915E+14   0.00   16.44\n  O + H2 = H + OH                   5.080E+04   2.67    6.29\n  H2 + O2 => 2 OH                   1.700E+13   0.00   47.78\n  ! Three-body recombination\n  H + OH + M <=> H2O + M            2.200E+22  -2.00    0.00\n    H2/2.5/ H2O/12.0/ N2/1.0/\n  ! Falloff reaction with LOW + TROE\n  H + O2 (+M) <=> HO2 (+M)          1.475E+12   0.60    0.00\n    LOW / 6.366E+20 -1.72 0.525 /\n    TROE / 0.5 1.0E-30 1.0E+30 1.0E+100 /\n    H2/2.0/ H2O/11.0/\n  ! Duplicate reaction pair\n  HO2 + HO2 <=> H2O + O2            1.300E+11   0.00   -1.63\n    DUPLICATE\n  HO2 + HO2 <=> H2O + O2            4.200E+14   0.00   11.98\n    DUP\n  ! Explicit REV and PLOG + SRI\n  O + O + M <=> O2 + M              1.890E+13   0.00   -1.788\n    REV / 1.800E+18 -1.00 118.0 /\n  H + O2 <=> HO2                    1.000E+12   0.00    0.00\n    PLOG / 0.1 1.0E+11 0.0 0.0 /\n    PLOG / 1.0 1.0E+12 0.0 0.0 /\n    PLOG / 10.0 5.0E+12 0.0 0.0 /\nEND",
  },
  {
    id: "chemkin-example-2",
    title: "CHEMKIN Example 2",
    category: "CHEMKIN",
    lang: "chemkin",
    description: "CHEMKIN (.inp) starter model",
    code: "ELEM H O END\nSPEC H2 O2 H2O END\nREAC JOULES/MOLE MOLECULES\n  2H2 + O2 => 2H2O  1.0E-10 0.0 40000.0\n    SRI / 0.5 100.0 2000.0 1.0 0.0 /\nEND",
  },
  {
    id: "cif-example-1",
    title: "CIF Example 1",
    category: "CIF",
    lang: "cif",
    description: "CIF (.cif) starter model",
    code: "( Top-level comment (with nested parens) );\n      DS 1 100/2;\n        9 INV_CELL;\n        L CAA;\n        B 4 6 2 3;\n      DF;\n      DD 1;\n      C 1 T 500 200;\n      E",
  },
  {
    id: "cif-example-2",
    title: "CIF Example 2",
    category: "CIF",
    lang: "cif",
    description: "CIF (.cif) starter model",
    code: "DS 10 100 1;\n        L CPG;\n        B 10 4 5 2 3 4;\n        L CMF;\n        P 0 0 10 0 10 10 0 10;\n        R 6 20 20;\n        W 4 0 0 20 0 20 15;\n        94 OUT 20 15 CMF;\n      DF;\n      C 10 MX MY R 0 1 T -100 250;\n      E",
  },
  {
    id: "comtrade-example-1",
    title: "COMTRADE Example 1",
    category: "COMTRADE",
    lang: "comtrade",
    description: "COMTRADE (.cfg) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<COMFEDE revisionYear="2010">\n  <Header stationName="ERCOT_WEST_345" deviceId="SEL_421_1" startTimestamp="2026-11-14T13:45:00.000Z" timeCode="-6T" />\n  <Events>\n    <Event sequenceNumber="1" timestamp="2026-11-14T13:45:00.020Z" offsetMs="20.000" channelId="50P" description="Zone 1 Trip" state="TRIP" phase="3P" />\n    <Event sequenceNumber="2" timestamp="2026-11-14T13:45:00.055Z" offsetMs="55.000" channelId="52A" description="Breaker Open" state="OPEN" phase="A" />\n  </Events>\n</COMFEDE>',
  },
  {
    id: "comtrade-example-2",
    title: "COMTRADE Example 2",
    category: "COMTRADE",
    lang: "comtrade",
    description: "COMTRADE (.cfg) starter model",
    code: "TEST_SUB,DEV1,1999\n10,2A,2D\n1,VA,A,,V,1.0,0.0,0,-32768,32767,1,1,S\n2,VB,B,,V,1.0,0.0,0,-32768,32767,1,1,S\n1,D1,0,0\n2,D2,0,0\n60\n1\n1000,1\n01/01/2026,00:00:00.000000\n01/01/2026,00:00:00.001000\nASCII\n1.0",
  },
  {
    id: "cplex-lp-example-1",
    title: "CPLEX LP Example 1",
    category: "CPLEX LP",
    lang: "cplex-lp",
    description: "CPLEX LP (.lp) starter model",
    code: "\\\\ Standard CPLEX LP full-feature test\nMaximize\n  obj: 3 x1 + 2.5 x2 - 4 x3 + 1.5e1 x4 + 10\nSubject To\n  c1: x1 + 2 x2 <= 10\n  c2: 3 x1 - x3 >= 4\n  c3: x2 + x4 = 6\nBounds\n  0 <= x1 <= 8\n  x2 >= 1\n  x3 free\n  -inf <= x4 <= +infinity\nGenerals\n  x1\nBinaries\n  y1 y2\nSemi-Continuous\n  s1\nSOS\n  sos1: S1:: y1:1 y2:2\nEnd",
  },
  {
    id: "cplex-lp-example-2",
    title: "CPLEX LP Example 2",
    category: "CPLEX LP",
    lang: "cplex-lp",
    description: "CPLEX LP (.lp) starter model",
    code: "Minimize\n  qp_obj: - 4 x1 - 6 x2\n          + [ 2 x1 ^ 2 - 2 x1 * x2 + 4 x2 ^ 2 ] / 2\nSubject To\n  cap: x1\n     + 2 x2 <= 5\n  eq1: x1 + x2 = 3\nEnd",
  },
  {
    id: "csmp-example-1",
    title: "CSMP Example 1",
    category: "CSMP",
    lang: "csmp",
    description: "CSMP (.csmp) starter model",
    code: "* IBM System/360 CSMP Damped Spring-Mass Example\nTITLE DAMPED SPRING-MASS SYSTEM\nINITIAL\n  CONST PI2 = 6.2831853\n  PARAM M = 1.0, C = 0.4, K = 4.0\n  INCON X0 = 1.0, V0 = 0.0\n  FIXED NSTEP\n  WN = SQRT(K / M)\nDYNAMIC\nSORT\n  XDD = (-C * XD - K * X) / M\n  XD = INTGRL(V0, XDD)\n  X = INTGRL(X0, XD)\nNOSORT\n  ENERGY = 0.5 * M * XD**2 + ...\n           0.5 * K * X**2\nTERMINAL\n  FINAL_E = ENERGY\nTIMER FINTIM = 10.0, DELT = 0.01, PRDEL = 0.5, OUTDEL = 0.5\nMETHOD RKSFX\nPRINT X, XD, ENERGY\nPRTPLT X(XD)\nEND\nSTOP",
  },
  {
    id: "csmp-example-2",
    title: "CSMP Example 2",
    category: "CSMP",
    lang: "csmp",
    description: "CSMP (.csmp) starter model",
    code: "TITLE NONLINEAR SERVO WITH MACRO AND TABLE\nFUNCTION CURVE = (0.0, 0.0), (1.0, 2.0), (2.0, 5.0)\nMACRO OUT = GAINBLK(IN, K)\n  OUT = K * IN\nENDMAC\nDYNAMIC\nPROCEDURE Y = SATPROC(U)\n  Y = LIMIT(-1.0, 1.0, U)\nENDPRO\n  U = AFGEN(CURVE, TIME)\n  Z = GAINBLK(U, 2.5)\nTIMER FINTIM = 2.0, DELT = 0.05\nEND",
  },
  {
    id: "csv-example-1",
    title: "CSV Example 1",
    category: "CSV",
    lang: "csv",
    description: "CSV (.csv) starter model",
    code: "time_s,bus1_v_pu,bus2_v_pu,freq_hz\n0.00,1.020,1.010,60.000\n0.10,1.018,1.007,59.985\n0.20,1.019,1.008,59.992\n0.30,1.020,1.010,60.000",
  },
  {
    id: "csv-example-2",
    title: "CSV Example 2",
    category: "CSV",
    lang: "csv",
    description: "CSV (.csv) starter model",
    code: "component,resistance_ohm,inductance_h,capacitance_f\nR1,100.0,0.0,0.0\nL1,0.05,0.5,0.0\nC1,0.0,0.0,1e-4",
  },
  {
    id: "cyme-example-1",
    title: "CYME Example 1",
    category: "CYME",
    lang: "cyme",
    description: "CYME (.sxst) starter model",
    code: "<CymeStudy>\n  <NetworkID>Feeder_12_47</NetworkID>\n  <Frequency>60</Frequency>\n  <Node><NodeID>SUB_1</NodeID><NominalKV>12.47</NominalKV></Node>\n  <Node><NodeID>N_2</NodeID><NominalKV>12.47</NominalKV></Node>\n  <Source><SourceID>SRC_1</SourceID><NodeID>SUB_1</NodeID><NominalKV>12.47</NominalKV><OperatingKV>12.72</OperatingKV></Source>\n  <Section>\n    <SectionID>SEC_1_2</SectionID>\n    <FromNodeID>SUB_1</FromNodeID>\n    <ToNodeID>N_2</ToNodeID>\n    <Phase>ABC</Phase>\n    <Length>500</Length>\n    <DeviceType>OverheadLine</DeviceType>\n    <R1>0.2</R1>\n    <X1>0.4</X1>\n  </Section>\n  <SpotLoad><LoadID>L_2</LoadID><NodeID>N_2</NodeID><Phase>ABC</Phase><KW>350</KW><KVAR>120</KVAR></SpotLoad>\n</CymeStudy>",
  },
  {
    id: "cyme-example-2",
    title: "CYME Example 2",
    category: "CYME",
    lang: "cyme",
    description: "CYME (.sxst) starter model",
    code: "[NODES]\nN1 0 0 12.47\nN2 100 0 12.47\n[SOURCES]\nS1 N1 12.47 12.47\n[SECTIONS]\nL1 N1 N2 ABC 250 OverheadLine 0.2 0.4\n[LOADS]\nLD1 N2 ABC 100 20",
  },
  {
    id: "datcom-example-1",
    title: "DATCOM Example 1",
    category: "DATCOM",
    lang: "datcom",
    description: "DATCOM (.dcm) starter model",
    code: " $FLTCON NMACH=2.0, MACH(1)=0.3,0.8, ALSCHD(1)=-2.0,0.0,4.0,8.0$\n $OPTINS SREF=250.0, CBARR=12.0, BLREF=36.0$\n $SYNTHS XCG=18.5, ZCG=0.0, XW=15.0, ZW=-1.0$\n $WGPLNF CHRDTP=4.5, SSPNE=18.0, CHRDR=16.0, SAVSI=25.0$\nNEXT CASE",
  },
  {
    id: "datcom-example-2",
    title: "DATCOM Example 2",
    category: "DATCOM",
    lang: "datcom",
    description: "DATCOM (.dcm) starter model",
    code: " $FLTCON NMACH=1.0, MACH(1)=0.6, RNNUB(1)=1.2E7$\n $OPTINS SREF=180.0, CBARR=10.5, BLREF=30.0$\n $HTPLNF CHRDTP=2.5, SSPNE=6.0, CHRDR=6.0, SAVSI=30.0$\nNEXT CASE",
  },
  {
    id: "dicom-rt-example-1",
    title: "DICOM-RT Example 1",
    category: "DICOM-RT",
    lang: "dicom-rt",
    description: "DICOM-RT (.dcm.json) starter model",
    code: ',\n              prescribedDoseGy: 40.0 + rand() * 35.0,\n            },\n          }),\n        },\n        {\n          ruleName: "DicomRtBeamToModelicaParam",\n          sourceLang: "dicom-rt",\n          targetLang: "modelica",\n          perturbTargetProp: "gantryAngleDeg",\n          makeSource: (i, rand) => ({\n            kind: "RtBeam",\n            name:',
  },
  {
    id: "dicom-rt-example-2",
    title: "DICOM-RT Example 2",
    category: "DICOM-RT",
    lang: "dicom-rt",
    description: "DICOM-RT (.dcm.json) starter model",
    code: ",\n            properties: {\n              name:",
  },
  {
    id: "dnp3-example-1",
    title: "DNP3 Example 1",
    category: "DNP3",
    lang: "dnp3",
    description: "DNP3 (.dnp3) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<DNP3DeviceProfile xmlns="http://www.dnp.org/DNP3/DeviceProfile/2010" id="SUB_RTU_01">\n  <DeviceIdentity>\n    <Vendor>Schweitzer Engineering Laboratories</Vendor>\n    <DeviceName>SEL-3530 Real-Time Automation Controller</DeviceName>\n    <Version>3.2.1</Version>\n  </DeviceIdentity>\n  <CommunicationSettings>\n    <OutstationAddress>102</OutstationAddress>\n    <MasterAddress>1</MasterAddress>\n  </CommunicationSettings>\n  <DNP3PointList>\n    <BinaryInputs>\n      <BinaryInput index="0" name="CB_52_STATUS" class="1" normalState="0"/>\n      <BinaryInput index="1" name="PUMP_1_RUNNING" class="1" normalState="0"/>\n      <BinaryInput index="2" name="HIGH_LEVEL_ALARM" class="1" normalState="0"/>\n    </BinaryInputs>\n    <BinaryOutputs>\n      <BinaryOutput index="0" name="CB_52_TRIP"/>\n      <BinaryOutput index="1" name="CB_52_CLOSE"/>\n    </BinaryOutputs>\n    <AnalogInputs>\n      <AnalogInput index="0" name="BUS_VOLTAGE_KV" class="2" deadband="0.5" mult="0.001" offset="0.0" units="kV" min="0" max="500"/>\n      <AnalogInput index="1" name="PUMP_DISCHARGE_PSI" class="2" deadband="2.0" mult="0.1" offset="14.7" units="psi" min="0" max="250"/>\n    </AnalogInputs>\n    <AnalogOutputs>\n      <AnalogOutput index="0" name="VFD_SPEED_TARGET" units="RPM" min="0" max="3600"/>\n    </AnalogOutputs>\n    <Counters>\n      <Counter index="0" name="TOTAL_ENERGY_KWH" class="1" units="kWh"/>\n    </Counters>\n  </DNP3PointList>\n</DNP3DeviceProfile>',
  },
  {
    id: "dnp3-example-2",
    title: "DNP3 Example 2",
    category: "DNP3",
    lang: "dnp3",
    description: "DNP3 (.dnp3) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<DNP3DeviceProfile xmlns="http://www.dnp.org/DNP3/DeviceProfile/2010" id="SUB_RTU_PLUGIN">\n  <DeviceIdentity>\n    <Vendor>General Electric</Vendor>\n    <DeviceName>GE D20 RTU</DeviceName>\n    <Version>5.0</Version>\n  </DeviceIdentity>\n  <CommunicationSettings>\n    <OutstationAddress>50</OutstationAddress>\n    <MasterAddress>1</MasterAddress>\n  </CommunicationSettings>\n  <DNP3PointList>\n    <BinaryInputs>\n      <BinaryInput index="0" name="LINE_CB_STATUS" class="1" normalState="1"/>\n    </BinaryInputs>\n    <BinaryOutputs>\n      <BinaryOutput index="0" name="TRIP_LINE_CB"/>\n    </BinaryOutputs>\n    <AnalogInputs>\n      <AnalogInput index="0" name="BUS_FREQ_HZ" class="2" deadband="0.02" mult="0.01" offset="60.0" units="Hz" min="55" max="65"/>\n    </AnalogInputs>\n    <Counters>\n      <Counter index="0" name="PULSE_ACCUM" class="1" units="pulses"/>\n    </Counters>\n  </DNP3PointList>\n</DNP3DeviceProfile>',
  },
  {
    id: "doe2-example-1",
    title: "DOE-2 BDL Example 1",
    category: "DOE-2 BDL",
    lang: "doe2",
    description: "DOE-2 BDL (.inp) starter model",
    code: 'INPUT LOADS UNITS = SI ..\n"M1" = MATERIAL TYPE = PROPERTIES THICKNESS = 0.2 CONDUCTIVITY = 1.4 ..\nSTOP ..',
  },
  {
    id: "doe2-example-2",
    title: "DOE-2 BDL Example 2",
    category: "DOE-2 BDL",
    lang: "doe2",
    description: "DOE-2 BDL (.inp) starter model",
    code: "INPUT ..\nTITLE LINE-1 *DOE-2 OFFICE BUILDING*\nRUN-PERIOD JAN 1 2025 THRU DEC 31 2025\nBUILD-PARAMETERS\n  AREA = 25000\n  AZIMUTH = 0\n..\nEND ..\nCOMPUTE ..",
  },
  {
    id: "dxf-example-1",
    title: "DXF Example 1",
    category: "DXF",
    lang: "dxf",
    description: "DXF (.dxf) starter model",
    code: "0\nSECTION\n2\nENTITIES\n0\nLINE\n8\n0\n10\n0.0\n20\n0.0\n11\n100.0\n21\n50.0\n0\nCIRCLE\n8\n0\n10\n50.0\n20\n25.0\n40\n15.0\n0\nENDSEC\n0\nEOF",
  },
  {
    id: "dxf-example-2",
    title: "DXF Example 2",
    category: "DXF",
    lang: "dxf",
    description: "DXF (.dxf) starter model",
    code: ": LINE from (2, 1, 0) to (6, 1, 0), base point (2, 1, 0) -> local vector (0,0)->(4,0)\n    // Mid block",
  },
  {
    id: "dynamo-example-1",
    title: "DYNAMO Example 1",
    category: "DYNAMO",
    lang: "dynamo",
    description: "DYNAMO (.dyn) starter model",
    code: "NOTE POPULATION GROWTH MODEL\n* CLASSIC MIT DYNAMO DECK\nL POP.K=POP.J+(DT)*(BIRTH.JK-DEATH.JK)\nN POP=1000\nR BIRTH.KL=POP.K*BR.K\nR DEATH.KL=POP.K*DR\nA BR.K=TABHL(BRTAB,CROWD.K,0,4,1)\nA CROWD.K=POP.K/CAP\nS NETGR.K=BIRTH.JK-DEATH.JK\nC DR=0.02, CAP=5000\nT BRTAB=0.05/0.04/0.03/0.02/0.01\nSPEC DT=0.25/LENGTH=50/PRTPER=5/PLTPER=2\nPRINT POP,BIRTH,DEATH\nPLOT POP=P(0,6000)/BIRTH=B\nRUN BASE",
  },
  {
    id: "dynamo-example-2",
    title: "DYNAMO Example 2",
    category: "DYNAMO",
    lang: "dynamo",
    description: "DYNAMO (.dyn) starter model",
    code: "L INV.K=INV.J+(DT)*(\nX PROD.JK-SHIP.JK)\nN INV=100\nR PROD.KL=10\nR SHIP.KL=8",
  },
  {
    id: "easy5-example-1",
    title: "EASY5 Example 1",
    category: "EASY5",
    lang: "easy5",
    description: "EASY5 (.ez5) starter model",
    code: 'MODEL: FlightControlActuator\nTITLE: "Pitch Axis Hydraulic Servo Loop"\n\nCOMPONENTS:\n  LA01 TYPE=GP/LA TITLE="Pitch Rate Lead-Lag" X=100 Y=200\n    XP: TAU1=0.05, TAU2=0.02, GAIN=2.5\n    S0: S1=0.0\n\n  SJ01 TYPE=GP/SJ TITLE="Error Summing Junction" X=300 Y=200\n    XP: SGN1=1.0, SGN2=-1.0, K1=1.0, K2=1.0\n\n  IN01 TYPE=GP/IN TITLE="Hydraulic Integrator" X=500 Y=200\n    XP: GAIN=10.0, UL=1.0, LL=-1.0\n    S0: S1=0.0\n\n  LM01 TYPE=GP/LM TITLE="Stroke Limiter" X=700 Y=200\n    XP: UL=0.8, LL=-0.8\n\nCONNECTIONS:\n  SJ01.OUT -> LA01.IN\n  LA01.OUT -> IN01.IN\n  IN01.OUT -> LM01.IN\n  LM01.OUT -> SJ01.IN2',
  },
  {
    id: "easy5-example-2",
    title: "EASY5 Example 2",
    category: "EASY5",
    lang: "easy5",
    description: "EASY5 (.ez5) starter model",
    code: 'MODEL: AeroUserComponent\nCOMPONENTS:\n  UG01 TYPE=GP/UG TITLE="Aerodynamic Damping Block"\n    PORTS: IN=input, OUT=output\n    XP: DAMP=0.15\n    FORTRAN:\n      ! Continuous derivative equation\n      SD(1) = -XP(1) * IN + S(1)\n      OUT = S(1)\n    ENDFORTRAN',
  },
  {
    id: "twentysim-example-1",
    title: "20-sim Mass-Spring-Damper Bond Graph",
    category: "20-sim",
    lang: "twentysim",
    description: "20-sim Bond Graph (.sid / .emx) mass-spring-damper oscillator",
    code: "model MassSpringDamper\n  submodels\n    Se F (effort = 2.0);\n    OneJunction j1;\n    I m (i = 1.0, p0 = 0.0);\n    R b (r = 1.0);\n    C k (c = 0.5, q0 = 0.0);\n  connections\n    F.p => j1.p;\n    j1.p => m.p;\n    j1.p => b.p;\n    j1.p => k.p;\nend MassSpringDamper;",
  },
  {
    id: "eclipse-example-1",
    title: "ECLIPSE Example 1",
    category: "ECLIPSE",
    lang: "eclipse",
    description: "ECLIPSE (.data) starter model",
    code: "RUNSPEC\nTITLE\n  DAE Reservoir Model\n/\nDIMENS\n  5 5 2 /\nFIELD\nOIL\nWATER\nGRID\nDX\n  50*100.0 /\nDY\n  50*100.0 /\nDZ\n  50*20.0 /\nPORO\n  50*0.22 /\nPERMX\n  50*150.0 /\nPERMY\n  50*150.0 /\nPERMZ\n  50*30.0 /\nPROPS\nPVTW\n  4000.0 1.025 3.0e-6 0.35 0.0 /\nROCK\n  4000.0 3.5e-6 /\nPVTO\n  500.0  1.12 1.8 /\n  4000.0 1.30 1.0 /\n/\nSOLUTION\nPRESSURE\n  50*4000.0 /\nSWAT\n  50*0.20 /\nSOIL\n  50*0.80 /\nSCHEDULE\nWELSPECS\n  'PROD_1' 'G1' 3 3 8000.0 'OIL' /\n/\nCOMPDAT\n  'PROD_1' 3 3 1 2 'OPEN' 2* 0.25 /\n/\nWCONPROD\n  'PROD_1' 'OPEN' 'BHP' 5* 2500.0 /\n/\nTSTEP\n  30 /\nEND",
  },
  {
    id: "eclipse-example-2",
    title: "ECLIPSE Example 2",
    category: "ECLIPSE",
    lang: "eclipse",
    description: "ECLIPSE (.data) starter model",
    code: "RUNSPEC\nTITLE\n  Offshore Reservoir Study\n/\n\nDIMENS\n  10 10 3 /\n\nFIELD\n\nOIL\nWATER\n\nSTART\n  1 'JAN' 2025 /\n\nGRID\nDX\n  300*100.0 /\nDY\n  300*100.0 /\nDZ\n  300*20.0 /\nTOPS\n  100*7500.0 /\nPORO\n  300*0.25 /\nPERMX\n  300*200.0 /\nPERMY\n  300*200.0 /\nPERMZ\n  300*50.0 /\n\nPROPS\nDENSITY\n  50.0 62.4 0.05 /\n\nPVDO\n  1000.0 1.10 1.50\n  2000.0 1.15 1.30\n  3000.0 1.20 1.15 /\n\nSWOF\n  0.20 0.00 0.90 5.0\n  0.50 0.20 0.35 1.5\n  0.80 0.75 0.00 0.0 /\n\nSOLUTION\nPRESSURE\n  300*3800.0 /\n\nSCHEDULE\nWELSPECS\n  'PROD_A' 'G1' 2 2 7600.0 'OIL' /\n/\n\nCOMPDAT\n  'PROD_A' 2 2 1 3 'OPEN' 1* 12.0 0.5 /\n/\n\nWCONPROD\n  'PROD_A' 'OPEN' 'ORAT' 2000.0 1* 1* 1* 1800.0 /\n/\n\nTSTEP\n  30.0 60.0 /\n\nEND",
  },
  {
    id: "edif-example-1",
    title: "EDIF Example 1",
    category: "EDIF",
    lang: "edif",
    description: "EDIF (.edf) starter model",
    code: '(edif rc_divider\n  (edifVersion 2 0 0)\n  (edifLevel 0)\n  (keywordMap (keywordLevel 0))\n  (status\n    (written\n      (timeStamp 2026 11 22 12 0 0)\n      (author "ModelScript")\n      (program "msx" (version "0.1.0"))\n      (comment "Sample EDIF 2.0.0 netlist")))\n  (external PRIMITIVES\n    (edifLevel 0)\n    (technology (numberDefinition))\n    (cell RES\n      (cellType GENERIC)\n      (view netlist\n        (viewType NETLIST)\n        (interface\n          (port P (direction INOUT))\n          (port N (direction INOUT)))))\n    (cell CAP\n      (cellType GENERIC)\n      (view netlist\n        (viewType NETLIST)\n        (interface\n          (port P (direction INOUT))\n          (port N (direction INOUT))))))\n  (library WORK\n    (edifLevel 0)\n    (technology (numberDefinition))\n    (cell (rename TopDiv "Top-Divider")\n      (cellType GENERIC)\n      (view netlist\n        (viewType NETLIST)\n        (interface\n          (port VIN (direction INPUT))\n          (port VOUT (direction OUTPUT))\n          (port GND (direction INOUT)))\n        (contents\n          (instance R1\n            (viewRef netlist (cellRef RES (libraryRef PRIMITIVES)))\n            (property R (number (e 10 3)))\n            (designator "R1"))\n          (instance C1\n            (viewRef netlist (cellRef CAP (libraryRef PRIMITIVES)))\n            (property C (string "100nF")))\n          (net N_IN (joined (portRef VIN) (portRef P (instanceRef R1))))\n          (net N_OUT (joined (portRef VOUT) (portRef N (instanceRef R1)) (portRef P (instanceRef C1))))\n          (net N_GND (joined (portRef GND) (portRef N (instanceRef C1))))))))\n  (design TopDesign (cellRef TopDiv (libraryRef WORK))))',
  },
  {
    id: "edif-example-2",
    title: "EDIF Example 2",
    category: "EDIF",
    lang: "edif",
    description: "EDIF (.edf) starter model",
    code: "RcStage` contains series R (1 kOhm) + shunt C (100 nF) to GND\n * - Top circuit",
  },
  {
    id: "endf6-example-1",
    title: "U-235 Evaluated Cross Section Header (MF=1/3)",
    category: "ENDF-6",
    lang: "endf6",
    description: "ENDF-6 (.endf) starter model",
    code: " 9228 1451 1234567890   0  0  0  0  0  0  0  0  0 92235 1451    1\n 9.223500+4 2.330250+2         -1          0          0          0 9228 1451    2\n 0.000000+0 0.000000+0          0          0          0          6 9228 1451    3\n 1.000000+0 2.000000+7          3          0         10          2 9228 1451    4\n 92-U-235   BNL        EVAL-JUL20  ENDF/B-VIII.0                 9228 1451    5",
  },
  {
    id: "endf6-example-2",
    title: "Elastic Scattering Cross Section (MF=3, MT=2)",
    category: "ENDF-6",
    lang: "endf6",
    description: "ENDF-6 (.endf) starter model",
    code: " 9.223500+4 2.330250+2          0          0          0          0 9228 3  2    1\n 0.000000+0 0.000000+0          0          0          1          4 9228 3  2    2\n          4          2                                            9228 3  2    3\n 1.000000-5 1.520000+1 2.530000-2 1.480000+1 1.000000+0 1.210000+1 9228 3  2    4\n 1.000000+6 4.500000+0                                            9228 3  2    5",
  },
  {
    id: "energyplus-example-1",
    title: "ENERGYPLUS Example 1",
    category: "ENERGYPLUS",
    lang: "energyplus",
    description: "ENERGYPLUS (.idf) starter model",
    code: "Building, HouseModel, 0, Suburbs;\nZone, LivingArea, 0, 0, 0, 0, 1, 1, 3.0, 120.0;\nZone, SleepingArea, 0, 6, 0, 0, 1, 1, 3.0, 90.0;\n\nMaterial, Brick, MediumRough, 0.15, 0.8, 1900, 840;\nConstruction, BrickWall, Brick;\nConstruction, DoublePaneWin, Brick;\n\nBuildingSurface:Detailed, LivingWall, Wall, BrickWall, LivingArea, Outdoors, , SunExposed, WindExposed, 0.5, 4, 0,0,3, 0,0,0, 6,0,0, 6,0,3;\nBuildingSurface:Detailed, SleepingWall, Wall, BrickWall, SleepingArea, Outdoors, , SunExposed, WindExposed, 0.5, 4, 6,0,3, 6,0,0, 11,0,0, 11,0,3;\nFenestrationSurface:Detailed, SouthWindow, Window, DoublePaneWin, LivingWall, , 0.5, , , 4, 1,0,2.5, 1,0,0.5, 4,0,0.5, 4,0,2.5;\n\nPeople, LivingPeople, LivingArea, OccSched, People, 2;\nLights, LivingLights, LivingArea, LightSched, LightingLevel, 150.0;\nElectricEquipment, LivingTV, LivingArea, EquipSched, EquipmentLevel, 200.0;\nZoneInfiltration:DesignFlowRate, LivingInf, LivingArea, InfSched, Flow/Zone, 0.01;\nZoneHVAC:IdealLoadsAirSystem, LivingHVAC, LivingArea;",
  },
  {
    id: "energyplus-example-2",
    title: "ENERGYPLUS Example 2",
    category: "ENERGYPLUS",
    lang: "energyplus",
    description: "ENERGYPLUS (.idf) starter model",
    code: "Building, TwoZoneNoMass, 0, Suburbs;\nZone, ZoneA, 0, 0, 0, 0, 1, 1, 3.0, 100.0;\nZone, ZoneB, 0, 5, 0, 0, 1, 1, 3.0, 100.0;\nMaterial:NoMass, InsulationR2, Rough, 2.5, 0.9, 0.7, 0.7;\nConstruction, R2Const, InsulationR2;\nBuildingSurface:Detailed, AdiabaticWallA, Wall, R2Const, ZoneA, Adiabatic, , NoSun, NoWind, 0.0, 4, 0,0,3, 0,0,0, 5,0,0, 5,5,3;\nBuildingSurface:Detailed, PartAB, Wall, R2Const, ZoneA, Surface, PartBA, NoSun, NoWind, 0.0, 4, 0,5,3, 0,5,0, 5,5,0, 5,5,3;\nBuildingSurface:Detailed, PartBA, Wall, R2Const, ZoneB, Surface, PartAB, NoSun, NoWind, 0.0, 4, 5,5,3, 5,5,0, 0,5,0, 0,5,3;",
  },
  {
    id: "epanet-example-2",
    title: "EPANET Example 1",
    category: "EPANET",
    lang: "epanet",
    description: "EPANET (.epanet) starter model",
    code: "[RESERVOIRS]\n R1  120.0\n\n[TANKS]\n T1  100.0  5.0  2.0  10.0  20.0  0\n\n[JUNCTIONS]\n J1  60.0  20.0\n\n[PIPES]\n P1  R1  J1  500  200  100  0  OPEN\n P2  J1  T1  400  150  100  0  OPEN",
  },
  {
    id: "epanet-example-3",
    title: "EPANET Example 2",
    category: "EPANET",
    lang: "epanet",
    description: "EPANET (.epanet) starter model",
    code: "[TITLE]\nSmall Municipal EPS Network with Tank and Diurnal Demand Pattern\n\n[JUNCTIONS]\n;ID    Elev   Demand   Pattern\n J1    10.0   20.0     PAT_RES\n J2    15.0   15.0     PAT_RES\n J3    20.0   10.0     PAT_RES\n\n[RESERVOIRS]\n;ID    Head\n RES1  100.0\n\n[TANKS]\n;ID    Elev   InitLevel  MinLevel  MaxLevel  Diam  MinVol\n TANK1 50.0   5.0        1.0       10.0      20.0  0.0\n\n[PIPES]\n;ID    Node1  Node2  Length  Diam   Roughness  MinorLoss  Status\n P1    RES1   J1     1000    300    130        0          OPEN\n P2    J1     J2     800     250    130        0          OPEN\n P3    J2     J3     600     200    130        0          OPEN\n P4    J2     TANK1  500     250    130        0          OPEN\n\n[PUMPS]\n;ID    Node1  Node2  Parameters\n PUMP1 J1     J2     POWER 25.0\n\n[PATTERNS]\n;ID       Multipliers\n PAT_RES  0.6  0.8  1.2  1.4  1.0  0.7\n\n[CONTROLS]\n LINK PUMP1 CLOSED IF NODE TANK1 ABOVE 8.5\n LINK PUMP1 OPEN IF NODE TANK1 BELOW 3.0\n\n[OPTIONS]\n UNITS       LPS\n HEADLOSS    H-W\n ACCURACY    0.001",
  },
  {
    id: "esl-example-1",
    title: "ESL Example 1",
    category: "ESL",
    lang: "esl",
    description: "ESL (.esl) starter model",
    code: "-- ESA ESL Orbital & Attitude Study\nSTUDY OrbitStudy\n  PACKAGE Constants\n    CONSTANT REAL: MU = 3.986004418e14;\n    CONSTANT REAL: G0 = 9.80665;\n  END PACKAGE Constants\n\n  SUBMODEL AttCtrl(IN REAL: err; OUT REAL: u)\n    CONSTANT REAL: KP = 2.5;\n  DYNAMIC\n    u = -KP * err;\n  END SUBMODEL AttCtrl\n\n  MODEL Spacecraft\n    REAL: theta, omega, u;\n    INTEGER: mode = 0;\n    LOGICAL: active = TRUE;\n  INITIAL\n    theta = 0.5;\n    omega = 0.0;\n  DYNAMIC\n    AttCtrl(theta, u);\n    theta' = omega;\n    omega' = u;\n    IF theta > 0.1 THEN\n      mode = 1;\n    ELSE\n      mode = 0;\n    END_IF\n    WHEN theta <= 0.0 THEN\n      active := FALSE;\n    END_WHEN\n  STEP\n    mode = mode + 1;\n  TERMINAL\n    active = FALSE;\n  END MODEL Spacecraft\n\n  SEGMENT PostFlight\n    REAL: metric = 0.0;\n  DYNAMIC\n    metric = 1.0;\n  END SEGMENT PostFlight\nEND STUDY OrbitStudy",
  },
  {
    id: "esl-example-2",
    title: "ESL Example 2",
    category: "ESL",
    lang: "esl",
    description: "ESL (.esl) starter model",
    code: "MODEL Harmonic\n  CONSTANT REAL: wn = 2.0;\n  REAL: x, v;\nINITIAL\n  x = 1.0;\n  v = 0.0;\nDYNAMIC\n  x' = v;\n  v' = -wn ** 2 * x;\nEND Harmonic",
  },
  {
    id: "esterel-example-1",
    title: "Esterel Example 1",
    category: "Esterel",
    lang: "esterel",
    description: "Esterel (.strl) starter model",
    code: "% Classic Berry ABRO module\n      %{ Multi-line Esterel comment }%\n      module ABRO:\n      input A, B, R;\n      output O;\n      loop\n        [ await A || await B ];\n        emit O\n      each R\n      end module",
  },
  {
    id: "esterel-example-2",
    title: "Esterel Example 2",
    category: "Esterel",
    lang: "esterel",
    description: "Esterel (.strl) starter model",
    code: "module Interfaces:\n      input A, B;\n      output O : integer;\n      inputoutput IO;\n      sensor TEMP : real;\n      relation A # B, A => IO;\n      nothing\n      end module",
  },
  {
    id: "fea-example-2",
    title: "FEA Example 1",
    category: "FEA",
    lang: "fea",
    description: "FEA (.fea) starter model",
    code: "** ─────────────────────────────────────────────────────────────────────────────\n** Abaqus / CalculiX Structural & Dynamic Modal Beam Benchmark\n** Validation case: Euler-Bernoulli & Timoshenko Cantilever Beam\n** ─────────────────────────────────────────────────────────────────────────────\n*HEADING\nDynamic Cantilever Beam Analysis: {{ Beam.name }}\n*NODE\n1, 0.0, 0.0, 0.0\n2, 0.0, {{ Beam.width }}, 0.0\n3, 0.0, {{ Beam.width }}, {{ Beam.height }}\n4, 0.0, 0.0, {{ Beam.height }}\n5, {{ Beam.length * 0.5 }}, 0.0, 0.0\n6, {{ Beam.length * 0.5 }}, {{ Beam.width }}, 0.0\n7, {{ Beam.length * 0.5 }}, {{ Beam.width }}, {{ Beam.height }}\n8, {{ Beam.length * 0.5 }}, 0.0, {{ Beam.height }}\n9, {{ Beam.length }}, 0.0, 0.0\n10, {{ Beam.length }}, {{ Beam.width }}, 0.0\n11, {{ Beam.length }}, {{ Beam.width }}, {{ Beam.height }}\n12, {{ Beam.length }}, 0.0, {{ Beam.height }}\n*ELEMENT, TYPE=C3D8R, ELSET=BEAM_ROOT\n1, 1, 2, 3, 4, 5, 6, 7, 8\n*ELEMENT, TYPE=C3D8R, ELSET=BEAM_TIP\n2, 5, 6, 7, 8, 9, 10, 11, 12\n*MATERIAL, NAME={{ Beam.material }}\n*ELASTIC\n {{ Beam.youngsModulus }}, {{ Beam.poissonsRatio }}\n*DENSITY\n {{ Beam.density }}\n*BOUNDARY\n1, 1, 3\n2, 1, 3\n3, 1, 3\n4, 1, 3\n*STEP, NAME=STATIC_TIP_LOAD\n*STATIC\n*CLOAD\n11, 3, {{ Beam.tipLoad }}\n12, 3, {{ Beam.tipLoad }}\n*END STEP\n*STEP, NAME=MODAL_FREQUENCY\n*FREQUENCY\n 5\n*END STEP",
  },
  {
    id: "fea-example-3",
    title: "FEA Example 2",
    category: "FEA",
    lang: "fea",
    description: "FEA (.fea) starter model",
    code: "*HEADING\nCantilever Beam Static Bending\n*NODE\n1, 0.0, 0.0, 0.0\n2, 1.0, 0.0, 0.0\n*ELEMENT, TYPE=B31, ELSET=BEAM\n1, 1, 2\n*MATERIAL, NAME=STEEL\n*ELASTIC\n210e9, 0.3\n*BOUNDARY\n1, 1, 6\n*STEP\n*STATIC\n*CLOAD\n2, 2, -1000.0\n*END STEP",
  },
  {
    id: "febio-example-1",
    title: "FEBIO Example 1",
    category: "FEBIO",
    lang: "febio",
    description: "FEBIO (.feb) starter model",
    code: '<?xml version="1.0" encoding="ISO-8859-1"?>\n<febio_spec version="4.0">\n  <Module type="solid"/>\n  <Control>\n    <analysis>STATIC</analysis>\n    <time_steps>20</time_steps>\n    <step_size>0.05</step_size>\n  </Control>\n  <Material>\n    <material id="1" name="Myocardium" type="Mooney-Rivlin">\n      <c1>2.5</c1>\n      <c2>0.5</c2>\n      <k>100.0</k>\n      <density>1.06</density>\n    </material>\n  </Material>\n  <Mesh>\n    <Nodes name="TissueNodes">\n      <node id="1">0.0, 0.0, 0.0</node>\n      <node id="2">1.0, 0.0, 0.0</node>\n      <node id="3">0.0, 1.0, 0.0</node>\n      <node id="4">0.0, 0.0, 1.0</node>\n    </Nodes>\n    <Elements type="tet4" name="VentricleDomain">\n      <elem id="1">1, 2, 3, 4</elem>\n    </Elements>\n    <NodeSet name="BaseNodes">\n      <node id="1"/>\n      <node id="2"/>\n      <node id="3"/>\n    </NodeSet>\n    <NodeSet name="ApexNodes">\n      <node id="4"/>\n    </NodeSet>\n    <Surface name="EpicardiumSurface">\n      <tri3 id="1">1, 2, 3</tri3>\n    </Surface>\n  </Mesh>\n  <MeshDomains>\n    <SolidDomain name="VentricleDomain" mat="1"/>\n  </MeshDomains>\n  <Boundary>\n    <bc name="FixBase" type="zero displacement" node_set="BaseNodes">\n      <x_dof>1</x_dof>\n      <y_dof>1</y_dof>\n      <z_dof>1</z_dof>\n    </bc>\n    <bc name="StretchApex" type="prescribed displacement" node_set="ApexNodes">\n      <dof>z</dof>\n      <value>0.2</value>\n    </bc>\n  </Boundary>\n  <Loads>\n    <surface_load name="BloodPressure" type="pressure" surface="EpicardiumSurface">\n      <pressure>12.0</pressure>\n    </surface_load>\n  </Loads>\n</febio_spec>',
  },
  {
    id: "febio-example-2",
    title: "FEBIO Example 2",
    category: "FEBIO",
    lang: "febio",
    description: "FEBIO (.feb) starter model",
    code: '<Node name="LiverSurgicalScene" dt="0.005">\n  <Node name="LiverFEM">\n    <MechanicalObject name="dofs" position="0 0 0  1 0 0  0 1 0  0 0 1" />\n    <TetrahedronSetTopologyContainer name="topo" tetrahedra="0 1 2 3" />\n    <TetrahedronFEMForceField name="FEM" youngModulus="3000" poissonRatio="0.45" />\n    <FixedConstraint name="FixedBase" indices="0 1 2" />\n  </Node>\n</Node>',
  },
  {
    id: "fiber-example-1",
    title: "FIBER Example 1",
    category: "FIBER",
    lang: "fiber",
    description: "FIBER (.fiber.geojson) starter model",
    code: ',\n              lengthKm: 1.0 + rand() * 120.0,\n            },\n          }),\n        },\n        {\n          ruleName: "FiberNodeToSysmlPart",\n          sourceLang: "fiber",\n          targetLang: "sysml2",\n          makeSource: (i) => ({\n            kind: "OpticalNode",\n            name:',
  },
  {
    id: "fiber-example-2",
    title: "FIBER Example 2",
    category: "FIBER",
    lang: "fiber",
    description: "FIBER (.fiber.geojson) starter model",
    code: ",\n            properties: {\n              name:",
  },
  {
    id: "fits-example-1",
    title: "FITS Example 1",
    category: "FITS",
    lang: "fits",
    description: "FITS (.fits) starter model",
    code: "SIMPLE  =                    T / Standard FITS format\nBITPIX  =                  -32 / IEEE single precision float\nNAXIS   =                    2 / 2D image\nNAXIS1  =                  512 / Width\nNAXIS2  =                  512 / Height\nOBJECT  = 'M31_ANDROMEDA'      / Target\nEND",
  },
  {
    id: "fits-example-2",
    title: "FITS Example 2",
    category: "FITS",
    lang: "fits",
    description: "FITS (.fits) starter model",
    code: "SIMPLE  =                    T / Standard FITS format\nBITPIX  =                   16 / 16-bit integer\nNAXIS   =                    2 / 2D spectrum\nNAXIS1  =                 2048 / Wavelength bins\nNAXIS2  =                    1 / 1D extracted\nCRVAL1  =              4000.00 / Angstroms\nCDELT1  =                 1.25 / Angstroms per pixel\nEND",
  },
  {
    id: "fortran-example-1",
    title: "FORTRAN Example 1",
    category: "FORTRAN",
    lang: "fortran",
    description: "FORTRAN (.f) starter model",
    code: "SUBROUTINE CONTROL(IN_VAL, OUT_VAL)\n  IMPLICIT NONE\n  REAL IN_VAL, OUT_VAL\n  REAL GAIN, LIMIT\n  INTEGER I\n  PARAMETER (GAIN = 2.5)\n\n  OUT_VAL = IN_VAL * GAIN\n\n  IF (OUT_VAL > 100.0) THEN\n    OUT_VAL = 100.0\n  ELSE IF (OUT_VAL < -100.0) THEN\n    OUT_VAL = -100.0\n  ELSE\n    OUT_VAL = OUT_VAL\n  END IF\n\n  DO I = 1, 10\n    OUT_VAL = OUT_VAL + 0.1\n  END DO\n\n  RETURN\nEND SUBROUTINE",
  },
  {
    id: "fortran-example-2",
    title: "FORTRAN Example 2",
    category: "FORTRAN",
    lang: "fortran",
    description: "FORTRAN (.f) starter model",
    code: "module linear_algebra\n  implicit none\n  private\n  public :: solve_system, dot\n\ncontains\n\n  subroutine solve_system(a, b, x, n)\n    integer, intent(in) :: n\n    real(8), intent(in) :: a(n, n), b(n)\n    real(8), intent(out) :: x(n)\n    integer :: i\n    do i = 1, n\n      x(i) = b(i) / a(i, i)\n    end do\n  end subroutine solve_system\n\n  function dot(v1, v2, n) result(res)\n    integer, intent(in) :: n\n    real(8), intent(in) :: v1(n), v2(n)\n    real(8) :: res\n    res = sum(v1 * v2)\n  end function dot\n\nend module linear_algebra",
  },
  {
    id: "gams-example-1",
    title: "GAMS Example 1",
    category: "GAMS",
    lang: "gams",
    description: "GAMS (.gms) starter model",
    code: "$title A Transportation Problem (TRNSPORT, SEQ=1)\n* Classic Dantzig (1963) transportation problem\n$ontext\n  Multi-line block comment ignored by the lexer.\n$offtext\n\nSets\n  i   canning plants   / seattle, san-diego /\n  j   markets          / new-york, chicago, topeka / ;\n\nParameters\n  a(i)  capacity of plant i in cases\n    / seattle    350\n      san-diego  600 /\n  b(j)  demand at market j in cases\n    / new-york   325\n      chicago    300\n      topeka     275 / ;\n\nTable d(i,j)  distance in thousands of miles\n                  new-york  chicago  topeka\n  seattle            2.5      1.7     1.8\n  san-diego          2.5      1.8     1.4 ;\n\nScalar f  freight in dollars per case per thousand miles / 90 / ;\nParameter c(i,j)  transport cost in thousands of dollars per case ;\nc(i,j) = f * d(i,j) / 1000 ;\n\nVariables\n  x(i,j)  shipment quantities in cases\n  z       total transportation costs in thousands of dollars ;\nPositive Variable x ;\n\nEquations\n  cost        define objective function\n  supply(i)   observe supply limit at plant i\n  demand(j)   satisfy demand at market j ;\n\ncost..        z  =e=  sum((i,j), c(i,j)*x(i,j)) ;\nsupply(i)..   sum(j, x(i,j))  =l=  a(i) ;\ndemand(j)..   sum(i, x(i,j))  =g=  b(j) ;\n\nModel transport / all / ;\nSolve transport using lp minimizing z ;\nDisplay x.l, x.m, z.l ;",
  },
  {
    id: "gams-example-2",
    title: "GAMS Example 2",
    category: "GAMS",
    lang: "gams",
    description: "GAMS (.gms) starter model",
    code: "Set i / i1*i5 / ;\nAlias (i, ip) ;\nParameter w(i) / i1 1, i2 2, i3 3, i4 4, i5 5 / ;\nBinary Variables y(i) ;\nInteger Variable k ;\nVariable obj ;\nEquations e1, e2(i) ;\ne1.. obj =e= sum(i$(ord(i) > 1), w(i) * y(i)) + k ;\ne2(i)$(ord(i) <= 3).. y(i) =l= 1 ;\nModel m / e1, e2 / ;\nSolve m using mip maximizing obj ;",
  },
  {
    id: "gaussian-example-1",
    title: "Gaussian Example 1",
    category: "Gaussian",
    lang: "gaussian",
    description: "Gaussian (.gjf) starter model",
    code: "! Water optimization and frequency calculation\n%chk=water.chk\n%mem=4GB\n%nprocshared=8\n%rwf=water.rwf\n#p B3LYP/6-31G(d) opt=(tight,calcfc) freq scrf=(pcm,solvent=water) pop=full scf=tight\n\nWater B3LYP/6-31G(d) Opt+Freq\n\n0 1\nO   0.000000   0.000000   0.117300\nH   0.000000   0.757200  -0.469200\nH   0.000000  -0.757200  -0.469200",
  },
  {
    id: "gaussian-example-2",
    title: "Gaussian Example 2",
    category: "Gaussian",
    lang: "gaussian",
    description: "Gaussian (.gjf) starter model",
    code: "%nproc=4\n#n MP2/cc-pVDZ opt\n\nHydrogen Peroxide Z-Matrix with Dummy Atom\n\n0 1\nO\nO 1 rOO\nX 2 1.0 1 90.0\nH 1 rOH 2 aHOO 3 90.0\nH 2 rOH 1 aHOO 4 dHOOH\nVariables:\nrOO = 1.452\nrOH = 0.965\naHOO = 100.0\nConstants:\ndHOOH = 111.5",
  },
  {
    id: "gcode-example-1",
    title: "3-Axis Sensor Bracket VMC (Pocket + Island + Drill)",
    category: "G-code",
    lang: "gcode",
    description:
      "Multi-operation 3-axis VMC G-code program with facing, stepped pocket roughing, boss finishing, and G81 drilling",
    code: `%\nO2026 (3-AXIS SENSOR BRACKET VMC)\n(STOCK 146 96 28)\nG21 G90 G17 G40 G49 G80\n\n(OP: T1 Face Mill Top)\nT01 M06\n(TOOL D=50 TYPE=FACE)\nS3200 M03\nG00 X-85.0 Y-32.0 Z15.0\nG00 Z2.0\nG01 Z-1.5 F450.0\nG01 X85.0 F1200.0\nG00 Y0.0\nG01 X-85.0\nG00 Y32.0\nG01 X85.0\nG00 Z15.0\n\n(OP: T2 Rough Pocket & Island)\nM05\nT02 M06\n(TOOL D=12 TYPE=FLAT)\nS6800 M03\nG00 X-42.0 Y-20.0 Z12.0\nG01 Z-5.5 F280.0\nG01 X42.0 Y-20.0 F820.0\nG03 X48.0 Y-14.0 I0.0 J6.0\nG01 X48.0 Y14.0\nG03 X42.0 Y20.0 I-6.0 J0.0\nG01 X-42.0 Y20.0\nG03 X-48.0 Y14.0 I0.0 J-6.0\nG01 X-48.0 Y-14.0\nG03 X-42.0 Y-20.0 I6.0 J0.0\nG01 X-36.0 Y-12.0\nG01 X36.0 Y-12.0\nG01 X36.0 Y12.0\nG01 X-36.0 Y12.0\nG01 X-36.0 Y-12.0\nG01 X-20.0 Y-4.0\nG01 X-20.0 Y0.0\nG02 X20.0 Y0.0 I20.0 J0.0\nG02 X-20.0 Y0.0 I-20.0 J0.0\nG00 Z5.0\nG00 X-42.0 Y-20.0\nG01 Z-10.5 F240.0\nG01 X42.0 Y-20.0 F760.0\nG03 X48.0 Y-14.0 I0.0 J6.0\nG01 X48.0 Y14.0\nG03 X42.0 Y20.0 I-6.0 J0.0\nG01 X-42.0 Y20.0\nG03 X-48.0 Y14.0 I0.0 J-6.0\nG01 X-48.0 Y-14.0\nG03 X-42.0 Y-20.0 I6.0 J0.0\nG01 X-36.0 Y-12.0\nG01 X-22.0 Y-12.0\nG01 X-22.0 Y12.0\nG01 X-36.0 Y12.0\nG01 X-36.0 Y-12.0\nG00 Z5.0\nG00 X22.0 Y-12.0\nG01 Z-10.5 F240.0\nG01 X36.0 Y-12.0 F760.0\nG01 X36.0 Y12.0\nG01 X22.0 Y12.0\nG01 X22.0 Y-12.0\nG00 Z15.0\n\n(OP: T3 Finish Contour & Boss)\nM05\nT03 M06\n(TOOL D=6 TYPE=FLAT)\nS9600 M03\nG00 X-45.0 Y-23.0 Z12.0\nG01 Z-11.0 F260.0\nG01 X45.0 Y-23.0 F640.0\nG03 X51.0 Y-17.0 I0.0 J6.0\nG01 X51.0 Y17.0\nG03 X45.0 Y23.0 I-6.0 J0.0\nG01 X-45.0 Y23.0\nG03 X-51.0 Y17.0 I0.0 J-6.0\nG01 X-51.0 Y-17.0\nG03 X-45.0 Y-23.0 I6.0 J0.0\nG00 Z5.0\nG00 X-16.0 Y0.0\nG01 Z-11.0 F220.0\nG02 X16.0 Y0.0 I16.0 J0.0 F520.0\nG02 X-16.0 Y0.0 I-16.0 J0.0\nG00 Z15.0\n\n(OP: T4 Drill 4-Hole Bolt Pattern)\nM05\nT04 M06\n(TOOL D=6 TYPE=DRILL)\nS4500 M03\nG00 X-60.0 Y-35.0 Z15.0\nG81 X-60.0 Y-35.0 Z-22.0 R2.0 F240.0\nX60.0 Y-35.0 Z-22.0\nX60.0 Y35.0 Z-22.0\nX-60.0 Y35.0 Z-22.0\nG80\nG00 Z25.0\nM05\nM30\n%`,
  },
  {
    id: "gcode-ump-sensor-bracket-workspace",
    title: "Sensor Bracket NIST UMP Workspace (G-code + SysML + AMPL + Modelica + OpenDSS)",
    category: "G-code",
    lang: "gcode",
    domain: "Manufacturing & UMP",
    description:
      "5-file NIST ASTM E3012 Unit Manufacturing Process (UMP) digital thread coupling 4-tool Sensor Bracket VMC G-code, SysML v2 sustainability requirements, AMPL feed/speed Cost + CO2e optimization, Modelica 3-axis spindle mechatronics, and OpenDSS 480V plant microgrid load modeling.",
    tags: ["G-code", "ASTM E3012", "NIST UMP", "SysML v2", "AMPL", "Modelica", "OpenDSS", "Digital Thread"],
    activeFile: "SensorBracket.gcode",
    fileNames: [
      "SensorBracket.gcode",
      "SustainabilityRequirements.sysml",
      "OptimizeMachining.mod",
      "SpindleMechatronics.mo",
      "PlantMicrogrid.dss",
    ],
    fileCount: 5,
    subFormats: ["gcode", "sysml", "mod", "mo", "dss"],
    code: `%
O2026 (3-AXIS SENSOR BRACKET VMC - NIST ASTM E3012 UMP)
(STOCK 146 96 28)
G21 G90 G17 G40 G49 G80

(OP: T1 Face Mill Top)
T01 M06
(TOOL D=50 TYPE=FACE)
S2000 M03
G00 X-98.0 Y-32.0 Z15.0
G00 Z2.0
G01 Z-1.5 F600.0
G01 X98.0 F2000.0
G00 Z5.0
G00 X98.0 Y0.0
G01 Z-1.5 F600.0
G01 X-98.0 F2000.0
G00 Z5.0
G00 X-98.0 Y32.0
G01 Z-1.5 F600.0
G01 X98.0 F2000.0
G00 Z15.0

(OP: T2 Rough Pocket & Island)
M05
T02 M06
(TOOL D=12 TYPE=FLAT)
S6800 M03
G00 X-42.0 Y-20.0 Z12.0
G01 Z-5.5 F500.0
G01 X42.0 Y-20.0 F1600.0
G03 X48.0 Y-14.0 I0.0 J6.0
G01 X48.0 Y14.0
G03 X42.0 Y20.0 I-6.0 J0.0
G01 X-42.0 Y20.0
G03 X-48.0 Y14.0 I0.0 J-6.0
G01 X-48.0 Y-14.0
G03 X-42.0 Y-20.0 I6.0 J0.0
G01 X-36.0 Y-12.0
G01 X36.0 Y-12.0
G01 X36.0 Y12.0
G01 X-36.0 Y12.0
G01 X-36.0 Y-12.0
G01 X-20.0 Y-4.0
G01 X-20.0 Y0.0
G02 X20.0 Y0.0 I20.0 J0.0
G02 X-20.0 Y0.0 I-20.0 J0.0
G00 Z5.0
G00 X-42.0 Y-20.0
G01 Z-10.5 F500.0
G01 X42.0 Y-20.0 F1500.0
G03 X48.0 Y-14.0 I0.0 J6.0
G01 X48.0 Y14.0
G03 X42.0 Y20.0 I-6.0 J0.0
G01 X-42.0 Y20.0
G03 X-48.0 Y14.0 I0.0 J-6.0
G01 X-48.0 Y-14.0
G03 X-42.0 Y-20.0 I6.0 J0.0
G01 X-36.0 Y-12.0
G01 X-22.0 Y-12.0
G01 X-22.0 Y12.0
G01 X-36.0 Y12.0
G01 X-36.0 Y-12.0
G00 Z5.0
G00 X22.0 Y-12.0
G01 Z-10.5 F500.0
G01 X36.0 Y-12.0 F1500.0
G01 X36.0 Y12.0
G01 X22.0 Y12.0
G01 X22.0 Y-12.0
G00 Z15.0

(OP: T3 Finish Contour & Boss)
M05
T03 M06
(TOOL D=6 TYPE=FLAT)
S9600 M03
G00 X-45.0 Y-23.0 Z12.0
G01 Z-11.0 F450.0
G01 X45.0 Y-23.0 F1200.0
G03 X51.0 Y-17.0 I0.0 J6.0
G01 X51.0 Y17.0
G03 X45.0 Y23.0 I-6.0 J0.0
G01 X-45.0 Y23.0
G03 X-51.0 Y17.0 I0.0 J-6.0
G01 X-51.0 Y-17.0
G03 X-45.0 Y-23.0 I6.0 J0.0
G00 Z5.0
G00 X-16.0 Y0.0
G01 Z-11.0 F450.0
G02 X16.0 Y0.0 I16.0 J0.0 F1000.0
G02 X-16.0 Y0.0 I-16.0 J0.0
G00 Z15.0

(OP: T4 Drill 4-Hole Bolt Pattern)
M05
T04 M06
(TOOL D=6 TYPE=DRILL)
S4500 M03
G00 X-60.0 Y-35.0 Z15.0
G81 X-60.0 Y-35.0 Z-22.0 R2.0 F450.0
X60.0 Y-35.0 Z-22.0
X60.0 Y35.0 Z-22.0
X-60.0 Y35.0 Z-22.0
G80
G00 Z25.0
M05
M30
%`,
    files: {
      "SensorBracket.gcode": `%
O2026 (3-AXIS SENSOR BRACKET VMC - NIST ASTM E3012 UMP)
(STOCK 146 96 28)
G21 G90 G17 G40 G49 G80

(OP: T1 Face Mill Top)
T01 M06
(TOOL D=50 TYPE=FACE)
S2000 M03
G00 X-98.0 Y-32.0 Z15.0
G00 Z2.0
G01 Z-1.5 F600.0
G01 X98.0 F2000.0
G00 Z5.0
G00 X98.0 Y0.0
G01 Z-1.5 F600.0
G01 X-98.0 F2000.0
G00 Z5.0
G00 X-98.0 Y32.0
G01 Z-1.5 F600.0
G01 X98.0 F2000.0
G00 Z15.0

(OP: T2 Rough Pocket & Island)
M05
T02 M06
(TOOL D=12 TYPE=FLAT)
S6800 M03
G00 X-42.0 Y-20.0 Z12.0
G01 Z-5.5 F500.0
G01 X42.0 Y-20.0 F1600.0
G03 X48.0 Y-14.0 I0.0 J6.0
G01 X48.0 Y14.0
G03 X42.0 Y20.0 I-6.0 J0.0
G01 X-42.0 Y20.0
G03 X-48.0 Y14.0 I0.0 J-6.0
G01 X-48.0 Y-14.0
G03 X-42.0 Y-20.0 I6.0 J0.0
G01 X-36.0 Y-12.0
G01 X36.0 Y-12.0
G01 X36.0 Y12.0
G01 X-36.0 Y12.0
G01 X-36.0 Y-12.0
G01 X-20.0 Y-4.0
G01 X-20.0 Y0.0
G02 X20.0 Y0.0 I20.0 J0.0
G02 X-20.0 Y0.0 I-20.0 J0.0
G00 Z5.0
G00 X-42.0 Y-20.0
G01 Z-10.5 F500.0
G01 X42.0 Y-20.0 F1500.0
G03 X48.0 Y-14.0 I0.0 J6.0
G01 X48.0 Y14.0
G03 X42.0 Y20.0 I-6.0 J0.0
G01 X-42.0 Y20.0
G03 X-48.0 Y14.0 I0.0 J-6.0
G01 X-48.0 Y-14.0
G03 X-42.0 Y-20.0 I6.0 J0.0
G01 X-36.0 Y-12.0
G01 X-22.0 Y-12.0
G01 X-22.0 Y12.0
G01 X-36.0 Y12.0
G01 X-36.0 Y-12.0
G00 Z5.0
G00 X22.0 Y-12.0
G01 Z-10.5 F500.0
G01 X36.0 Y-12.0 F1500.0
G01 X36.0 Y12.0
G01 X22.0 Y12.0
G01 X22.0 Y-12.0
G00 Z15.0

(OP: T3 Finish Contour & Boss)
M05
T03 M06
(TOOL D=6 TYPE=FLAT)
S9600 M03
G00 X-45.0 Y-23.0 Z12.0
G01 Z-11.0 F450.0
G01 X45.0 Y-23.0 F1200.0
G03 X51.0 Y-17.0 I0.0 J6.0
G01 X51.0 Y17.0
G03 X45.0 Y23.0 I-6.0 J0.0
G01 X-45.0 Y23.0
G03 X-51.0 Y17.0 I0.0 J-6.0
G01 X-51.0 Y-17.0
G03 X-45.0 Y-23.0 I6.0 J0.0
G00 Z5.0
G00 X-16.0 Y0.0
G01 Z-11.0 F450.0
G02 X16.0 Y0.0 I16.0 J0.0 F1000.0
G02 X-16.0 Y0.0 I-16.0 J0.0
G00 Z15.0

(OP: T4 Drill 4-Hole Bolt Pattern)
M05
T04 M06
(TOOL D=6 TYPE=DRILL)
S4500 M03
G00 X-60.0 Y-35.0 Z15.0
G81 X-60.0 Y-35.0 Z-22.0 R2.0 F450.0
X60.0 Y-35.0 Z-22.0
X60.0 Y35.0 Z-22.0
X-60.0 Y35.0 Z-22.0
G80
G00 Z25.0
M05
M30
%`,
      "SustainabilityRequirements.sysml": `package SensorBracketUMP {
  private import ScalarValues::*;

  part def MachiningUMP {
    doc /* NIST ASTM E3012-20 Unit Manufacturing Process (UMP) model for 6061-T6 Sensor Bracket VMC. */
    attribute materialId : String = "6061-T6";
    attribute stockMassKg : Real = 1.0596;
    attribute swarfMassKg : Real = 0.1807;
    attribute finalPartMassKg : Real = 0.8789;
    attribute energy_kWh : Real = 0.0903;
    attribute co2_kg : Real = 0.0349;
    attribute cycle_time_s : Real = 116.07;
    attribute unit_cost_usd : Real = 26.41;
  }

  action def FaceAndPocket {
    doc /* 4-tool VMC sequence: T01 Face Mill -> T02 Rough Pocket & Boss -> T03 Finish Contour -> T04 Drill 4x M6. */
    in rawStockKg : Real;
    out finishedPartKg : Real;
    action faceTop;
    action roughPocketAndIsland;
    action finishContourAndBoss;
    action drillBoltPattern;
  }

  requirement <'UMP-REQ-01'> EnergyBudgetReq {
    doc /* Electrical energy per bracket shall not exceed 0.45 kWh. */
    subject ump : MachiningUMP;
    require constraint { ump.energy_kWh <= 0.45 }
  }

  requirement <'UMP-REQ-02'> CarbonBudgetReq {
    doc /* Scope 2 machining carbon emissions shall not exceed 0.25 kg CO2e. */
    subject ump : MachiningUMP;
    require constraint { ump.co2_kg <= 0.25 }
  }

  requirement <'UMP-REQ-03'> CycleTimeReq {
    doc /* Total VMC cycle time shall not exceed 120 seconds. */
    subject ump : MachiningUMP;
    require constraint { ump.cycle_time_s <= 120 }
  }

  requirement <'UMP-REQ-04'> UnitCostReq {
    doc /* Amortized unit manufacturing cost shall not exceed 50 USD. */
    subject ump : MachiningUMP;
    require constraint { ump.unit_cost_usd <= 50 }
  }

  part sensorBracketProcess : MachiningUMP;

  satisfy EnergyBudgetReq by sensorBracketProcess;
  satisfy CarbonBudgetReq by sensorBracketProcess;
  satisfy CycleTimeReq by sensorBracketProcess;
  satisfy UnitCostReq by sensorBracketProcess;
}`,
      "OptimizeMachining.mod": `# ASTM E3012-20 NIST UMP Machining Feed & Speed Optimization (AMPL)
# Optimizes spindle speeds S[op] (RPM) and feedrates F[op] (mm/min) to minimize Cost + CO2e.
set OPS := {"T1_Face", "T2_Rough", "T3_Finish", "T4_Drill"};

param tool_d {OPS} > 0 :=
  "T1_Face" 50.0, "T2_Rough" 12.0, "T3_Finish" 6.0, "T4_Drill" 6.0;
param cut_len_mm {OPS} > 0 :=
  "T1_Face" 588.0, "T2_Rough" 1420.0, "T3_Finish" 520.0, "T4_Drill" 168.0;
param mrr_base_kw {OPS} >= 0 :=
  "T1_Face" 1.15, "T2_Rough" 1.28, "T3_Finish" 0.42, "T4_Drill" 0.58;
param S_min {OPS} > 0 :=
  "T1_Face" 1200, "T2_Rough" 4500, "T3_Finish" 6500, "T4_Drill" 2800;
param S_max {OPS} > 0 :=
  "T1_Face" 3600, "T2_Rough" 9000, "T3_Finish" 12000, "T4_Drill" 6000;
param F_min {OPS} > 0 :=
  "T1_Face" 800.0, "T2_Rough" 700.0, "T3_Finish" 500.0, "T4_Drill" 220.0;
param F_max {OPS} > 0 :=
  "T1_Face" 2400.0, "T2_Rough" 2000.0, "T3_Finish" 1600.0, "T4_Drill" 650.0;
param S_nom {OPS} > 0 :=
  "T1_Face" 2000, "T2_Rough" 6800, "T3_Finish" 9600, "T4_Drill" 4500;
param F_nom {OPS} > 0 :=
  "T1_Face" 2000.0, "T2_Rough" 1550.0, "T3_Finish" 1100.0, "T4_Drill" 450.0;

param machine_rate_usd_s := 85.0 / 3600.0;
param elec_rate_usd_kwh := 0.16;
param grid_co2_kg_kwh := 0.386;
param carbon_weight_usd_kg := 0.085;
param idle_power_kw := 1.40;
param spindle_tare_kw := 0.60;
param tool_cost_usd := 42.0;
param taylor_c := 420.0;
param taylor_n := 0.35;
param pi := 3.141592653589793;

var S {op in OPS} >= S_min[op], <= S_max[op];
var F {op in OPS} >= F_min[op], <= F_max[op];
var cut_time_s {op in OPS} >= 1.0;
var energy_kwh {op in OPS} >= 0.0;
var co2_kg {op in OPS} >= 0.0;
var op_cost_usd {op in OPS} >= 0.0;

minimize Total_Cost_And_CO2e:
  sum {op in OPS} (op_cost_usd[op] + carbon_weight_usd_kg * co2_kg[op]);

subject to Cutting_Time_Def {op in OPS}:
  cut_time_s[op] * F[op] = 60.0 * cut_len_mm[op];

subject to Energy_Def {op in OPS}:
  energy_kwh[op] =
    (idle_power_kw + spindle_tare_kw * (S[op] / S_nom[op])
      + mrr_base_kw[op] * (F[op] / F_nom[op])) * (cut_time_s[op] / 3600.0);

subject to Carbon_Def {op in OPS}:
  co2_kg[op] = grid_co2_kg_kwh * energy_kwh[op];

subject to Cost_Def {op in OPS}:
  op_cost_usd[op] =
    machine_rate_usd_s * cut_time_s[op]
    + elec_rate_usd_kwh * energy_kwh[op]
    + tool_cost_usd * (cut_time_s[op] / 60.0)
      * ((pi * tool_d[op] * S[op] / 1000.0) / taylor_c) ^ (1.0 / taylor_n);

subject to Cycle_Time_Limit:
  sum {op in OPS} cut_time_s[op] <= 120.0;

subject to Energy_Limit:
  sum {op in OPS} energy_kwh[op] <= 0.45;

subject to Carbon_Limit:
  sum {op in OPS} co2_kg[op] <= 0.25;`,
      "SpindleMechatronics.mo": `model SpindleMechatronics "3-axis VMC servo drive, spindle power & thermal balance (ASTM E3012 UMP)"
  parameter Real m_table = 145.0 "X/Y saddle + workpiece moving mass [kg]";
  parameter Real m_head = 95.0 "Z spindle head mass [kg]";
  parameter Real eta_servo = 0.88 "3-axis ballscrew/servo efficiency [-]";
  parameter Real eta_spindle = 0.90 "Spindle VFD + motor efficiency [-]";
  parameter Real P_idle = 1400.0 "Controller, lube, and coolant pump idle load [W]";
  parameter Real P_tare = 600.0 "Spindle no-load bearing tare at nominal RPM [W]";
  parameter Real omega_nom = 628.3185 "Nominal spindle speed [rad/s]";
  parameter Real C_th = 42000.0 "Spindle housing thermal capacitance [J/K]";
  parameter Real G_th = 48.0 "Spindle chiller + ambient conductance [W/K]";
  parameter Real T_amb = 295.15 "Shop-floor ambient temperature [K]";
  parameter Real grid_co2_kg_kwh = 0.386 "Grid emission factor [kgCO2e/kWh]";

  Real omega_spindle "Spindle angular velocity [rad/s]";
  Real tau_cut "Kienzle cutting torque load [N.m]";
  Real v_x "X-axis table feed velocity [m/s]";
  Real v_y "Y-axis saddle feed velocity [m/s]";
  Real v_z "Z-axis quill feed velocity [m/s]";
  Real P_servo "3-axis servo drive electrical power [W]";
  Real P_spindle "Spindle electrical power [W]";
  Real P_loss "Spindle + drive thermal dissipation [W]";
  Real P_total "Total VMC electrical power [W]";
  Real T_spindle(start = 295.15) "Spindle bearing housing temperature [K]";
  Real E_kWh(start = 0.0) "Cumulative machining electrical energy [kWh]";
  Real CO2_kg "Cumulative Scope 2 carbon footprint [kg]";
equation
  omega_spindle = if time < 22.0 then 209.44
                  elseif time < 84.0 then 712.09
                  elseif time < 105.0 then 1005.31
                  else 471.24;
  tau_cut = if time < 22.0 then 3.14
            elseif time < 84.0 then 1.82
            elseif time < 105.0 then 0.60
            else 0.64;
  v_x = if time < 22.0 then 0.0333 elseif time < 84.0 then 0.025 else 0.018;
  v_y = if time < 84.0 then 0.015 else 0.012;
  v_z = if time >= 105.0 then 0.0075 else 0.002;

  P_servo = (320.0 * abs(v_x) + 280.0 * abs(v_y) + (m_head * 9.81 + 180.0) * abs(v_z)
             + 180.0 * (abs(v_x) + abs(v_y) + abs(v_z)) / 0.05) / eta_servo;
  P_spindle = (tau_cut * omega_spindle + P_tare * (omega_spindle / omega_nom)) / eta_spindle;
  P_total = P_idle + P_servo + P_spindle;
  P_loss = (1.0 - eta_spindle) * P_spindle + 0.35 * P_tare * (omega_spindle / omega_nom) + 0.12 * P_servo;

  C_th * der(T_spindle) = P_loss - G_th * (T_spindle - T_amb);
  der(E_kWh) = P_total / 3.6e6;
  CO2_kg = E_kWh * grid_co2_kg_kwh;

  annotation(experiment(StartTime = 0.0, StopTime = 116.1, Interval = 0.1));
end SpindleMechatronics;`,
      "PlantMicrogrid.dss": `! ASTM E3012-20 NIST UMP Plant Microgrid & 480V VMC Feeder (OpenDSS)
Clear

New Circuit.PlantMicrogrid480V basekv=12.47 pu=1.01 phases=3 bus1=UtilitySub

New Transformer.PlantStepDown Phases=3 Windings=2 buses=[UtilitySub, Plant480V] kvs=[12.47, 0.48] kvas=[500, 500] %loadloss=1.1 XHL=4.5
New Line.ShopFeederBusway bus1=Plant480V bus2=VmcPanel480V phases=3 R1=0.012 X1=0.024 Length=0.05 units=km

New LoadShape.CncMilling_LS npts=6 minterval=0.3333 mult=(0.35, 0.85, 1.00, 0.92, 0.78, 0.40)
New Load.VMC_SensorBracket bus1=VmcPanel480V phases=3 kv=0.48 kw=4.55 pf=0.92 daily=CncMilling_LS
New PVSystem.PlantRoofPV bus1=Plant480V phases=3 kv=0.48 kVA=50 Pmpp=45 irradiance=0.85

Set VoltageBases=[12.47, 0.48]
CalcVoltageBases
Solve`,
    },
  },
  {
    id: "gcode-example-2",
    title: "Circular Arc Interpolation (G02/G03)",
    category: "G-code",
    lang: "gcode",
    description: "G-code (.nc) starter model",
    code: "G21 G90 G17\nG00 X25.0 Y0.0 Z5.0\nG01 Z-1.5 F100.0\nG02 X-25.0 Y0.0 I-25.0 J0.0 F250.0\nG02 X25.0 Y0.0 I25.0 J0.0\nG00 Z10.0\nM30",
  },
  {
    id: "gdsii-example-1",
    title: "GDSII Example 1",
    category: "GDSII",
    lang: "gdsii",
    description: "GDSII (.gds) starter model",
    code: '# Cleanroom CMOS sample layout\nHEADER 600\nBGNLIB\nLIBNAME CMOS_TEST_LIB\nUNITS 1e-3 1e-9\n\nBGNSTR\nSTRNAME VIA_CELL\n  BOUNDARY\n  LAYER 4\n  DATATYPE 0\n  XY 0: 0  220: 0  220: 220  0: 220  0: 0\n  ENDEL\nENDSTR\n\nBGNSTR\nSTRNAME TOP_CELL\n  BOUNDARY\n  LAYER 1\n  DATATYPE 0\n  XY 0: 0  2000: 0  2000: 2000  0: 2000  0: 0\n  ENDEL\n  PATH\n  LAYER 5\n  DATATYPE 0\n  PATHTYPE 2\n  WIDTH 240\n  XY 100: 500  1900: 500\n  ENDEL\n  SREF\n  SNAME VIA_CELL\n  STRANS 1000000000000000\n  MAG 1.0\n  ANGLE 90.0\n  XY 500: 500\n  ENDEL\n  AREF\n  SNAME VIA_CELL\n  COLROW 2 3\n  XY 0: 0  1000: 0  0: 1500\n  ENDEL\n  TEXT\n  LAYER 5\n  TEXTTYPE 0\n  XY 100: 500\n  STRING "VDD"\n  ENDEL\nENDSTR\nENDLIB',
  },
  {
    id: "gdsii-example-2",
    title: "GDSII Example 2",
    category: "GDSII",
    lang: "gdsii",
    description: "GDSII (.gds) starter model",
    code: "HEADER 600\nBGNLIB\nLIBNAME BAD_LIB\nBGNSTR\nSTRNAME OPEN_CELL\n  FOOBAR 123\n  BOUNDARY\n  LAYER 1",
  },
  {
    id: "genbank-example-1",
    title: "GENBANK Example 1",
    category: "GENBANK",
    lang: "genbank",
    description: "GENBANK (.gb) starter model",
    code: "LOCUS       pMismatch                250 bp    DNA     linear   SYN 04-NOV-2026\nORIGIN\n        1 atggccattg taatgggccg ctgaaagggt gcccgatag\n//",
  },
  {
    id: "genbank-example-2",
    title: "GENBANK Example 2",
    category: "GENBANK",
    lang: "genbank",
    description: "GENBANK (.gb) starter model",
    code: "LOCUS       pBadChar                  12 bp    DNA     linear   SYN 04-NOV-2026\nORIGIN\n        1 atggcczttg ta\n//",
  },
  {
    id: "gensys-example-2",
    title: "GENSYS Example 1",
    category: "GENSYS",
    lang: "gensys",
    description: "GENSYS (.calc) starter model",
    code: "subsystem coach\nbody carbody 30000 120000 1500000 1500000 0.0 0.0 1.2\nwheelset ax1 1500 1.435 0.46 0.05",
  },
  {
    id: "gensys-example-3",
    title: "GENSYS Example 2",
    category: "GENSYS",
    lang: "gensys",
    description: "GENSYS (.calc) starter model",
    code: ',\n              massKg: 25000.0 + rand() * 20000.0,\n            },\n          }),\n        },\n        {\n          ruleName: "GensysTrackToSysmlPart",\n          sourceLang: "gensys",\n          targetLang: "sysml2",\n          perturbTargetProp: "gaugeMm",\n          makeSource: (i, rand) => ({\n            kind: "TrackSegment",\n            name:',
  },
  {
    id: "gerber-example-1",
    title: "Gerber Example 1",
    category: "Gerber",
    lang: "gerber",
    description: "Gerber (.gbr) starter model",
    code: "@modelscript/gerber`:\n * 1. 2-Layer PCB (Top Copper + Bottom Ground Plane) trace, pad, arc, and region copper area\n *    and trace-length analytical parity.\n * 2. Inch (",
  },
  {
    id: "gerber-example-2",
    title: "Gerber Example 2",
    category: "Gerber",
    lang: "gerber",
    description: "Gerber (.gbr) starter model",
    code: ") vs Millimeter (`%MOMM*%`) coordinate conversion exact parity (25.4 mm/in).\n * 3. IPC-2221 copper trace DC resistance (20 C and 65 C) & parallel-plate capacitance parity\n *    with explicit",
  },
  {
    id: "gproms-example-1",
    title: "GPROMS Example 1",
    category: "GPROMS",
    lang: "gproms",
    description: "GPROMS (.gproms) starter model",
    code: ',\n            },\n          }),\n        },\n        {\n          ruleName: "GpromsParamToModelicaParam",\n          sourceLang: "gproms",\n          targetLang: "modelica",\n          perturbTargetProp: "defaultValue",\n          makeSource: (i, rand) => ({\n            kind: "GpromsParameter",\n            name:',
  },
  {
    id: "gproms-example-2",
    title: "GPROMS Example 2",
    category: "GPROMS",
    lang: "gproms",
    description: "GPROMS (.gproms) starter model",
    code: ",\n            properties: {\n              name:",
  },
  {
    id: "gpss-example-1",
    title: "GPSS Example 1",
    category: "GPSS",
    lang: "gpss",
    description: "GPSS (.gps) starter model",
    code: "* MODEL: GordonBarbershop\n* Geoffrey Gordon (1961) Classic Single-Barber Queueing Model\n      GENERATE 18,6         ; Customers arrive every 18 +/- 6 minutes\n      QUEUE    LINE         ; Enter waiting line\n      SEIZE    JOE          ; Capture barber Joe\n      DEPART   LINE         ; Leave waiting line\n      ADVANCE  16,4         ; Haircut takes 16 +/- 4 minutes\n      RELEASE  JOE          ; Free barber Joe\n      TERMINATE 1           ; Customer exits\n      START    100          ; Simulate 100 customers\n      END",
  },
  {
    id: "gpss-example-2",
    title: "GPSS Example 2",
    category: "GPSS",
    lang: "gpss",
    description: "GPSS (.gps) starter model",
    code: "; MODEL: MultiServerShop\nCHAIRS STORAGE 3\nBARBER EQU 1,F\nEXPON FUNCTION RN1,C4\n0,0/.5,.693/.9,2.303/.99,4.605\nWAIT TABLE M1,10,10,20\n      GENERATE 10,FN$EXPON,,,2\n      QUEUE    LOBBY\n      TEST G   Q$LOBBY,10,ENTER_SHOP\n      TRANSFER ,BALK\nENTER_SHOP ENTER CHAIRS,1\n      DEPART   LOBBY\n      ADVANCE  25,FN$EXPON\n      LEAVE    CHAIRS,1\n      TABULATE WAIT\n      TERMINATE 1\nBALK  TERMINATE 1\n      START    200\n      END",
  },
  {
    id: "grib-example-1",
    title: "WMO GRIB Example 1",
    category: "WMO GRIB",
    lang: "grib",
    description: "WMO GRIB (.grb) starter model",
    code: '# Synoptic 500 hPa Temperature & Geopotential Height\nGRIB edition=1\n  IS {\n    edition = 1\n  }\n  PDS {\n    tableVersion = 2\n    center = 7\n    parameter = TMP\n    levelType = ISBL\n    level = 500\n    date = "2026-01-15T12:00"\n    decimalScale = 1\n  }\n  GDS {\n    gridType = 0\n    ni = 3\n    nj = 2\n    la1 = 60.0\n    lo1 = -100.0\n    la2 = 40.0\n    lo2 = -60.0\n    di = 20.0\n    dj = 20.0\n  }\n  BDS {\n    bitsPerValue = 16\n    binaryScale = 0\n    referenceValue = 240.0\n    values = [245.2, 246.8, 248.1, 252.0, 253.5, 255.4]\n  }\n7777',
  },
  {
    id: "grib-example-2",
    title: "WMO GRIB Example 2",
    category: "WMO GRIB",
    lang: "grib",
    description: "WMO GRIB (.grb) starter model",
    code: 'GRIB edition=1\n  PDS { parameter = PRMSL, levelType = MSL, level = 0, date = "2026-02-01T00:00", decimalScale = 1 }\n  GDS { ni = 2, nj = 2, la1 = 50, lo1 = -10, la2 = 40, lo2 = 0, di = 10, dj = 10 }\n  BDS { bitsPerValue = 12, binaryScale = 2, referenceValue = 1000000, packedValues = [0, 100, 200, 300] }\n7777',
  },
  {
    id: "gridlabd-example-1",
    title: "GRIDLABD Example 1",
    category: "GRIDLABD",
    lang: "gridlabd",
    description: "GRIDLABD (.glm) starter model",
    code: "// IEEE 4-node test feeder excerpt\n#set profiler=1\n#define VSOURCE=7200\n\nclock {\n  timezone EST+5EDT;\n  starttime '2000-01-01 00:00:00';\n  stoptime '2000-01-01 01:00:00';\n}\n\nmodule powerflow {\n  solver_method NR;\n}\n\nschedule load_shape {\n  * 0-5 * * * 0.5;\n  * 6-17 * * * 1.0;\n  * 18-23 * * * 0.8;\n}\n\nobject overhead_line_conductor:100 {\n  name cond_336;\n  resistance 0.306;\n}\n\nobject line_configuration:300 {\n  name lc_300;\n  conductor_A cond_336;\n  z11 0.4576+1.0780j;\n}\n\nobject transformer_configuration:400 {\n  name xfmr_cfg_400;\n  connect_type WYE_WYE;\n  power_rating 6000 kVA;\n  primary_voltage 12470 V;\n  secondary_voltage 4160 V;\n  resistance 0.01;\n  reactance 0.06;\n}\n\nobject node {\n  name node_1;\n  phases ABCN;\n  bustype SWING;\n  nominal_voltage 7.2 kV;\n}\n\nobject node {\n  name node_2;\n  phases ABCN;\n  nominal_voltage 7200 V;\n}\n\nobject overhead_line {\n  name line_1_2;\n  phases ABCN;\n  from node_1;\n  to node_2;\n  length 2000 ft;\n  configuration lc_300;\n}\n\nobject transformer {\n  name xfmr_2_3;\n  phases ABCN;\n  from node_2;\n  to node_3;\n  configuration xfmr_cfg_400;\n}\n\nobject load {\n  name node_3;\n  phases ABCN;\n  nominal_voltage 2400 V;\n  constant_power_A 1800+871.78j kVA;\n  constant_power_B 1800+871.78j kVA;\n  constant_power_C 1800+871.78j kVA;\n\n  object inverter {\n    name inv_3;\n    rated_power 50 kW;\n    object solar {\n      name pv_3;\n      area 250;\n      efficiency 0.2;\n    }\n  }\n}",
  },
  {
    id: "gridlabd-example-2",
    title: "GRIDLABD Example 2",
    category: "GRIDLABD",
    lang: "gridlabd",
    description: "GRIDLABD (.glm) starter model",
    code: "module powerflow;\nobject line_configuration {\n  name lc1;\n  z11 0.4+0.8j;\n}\nobject transformer_configuration {\n  name tc1;\n  primary_voltage 7200 V;\n  secondary_voltage 240 V;\n  power_rating 500 kVA;\n  resistance 0.01;\n  reactance 0.05;\n}\nobject node {\n  name sub;\n  bustype SWING;\n  nominal_voltage 7200 V;\n}\nobject node {\n  name mid;\n  nominal_voltage 7200 V;\n}\nobject meter {\n  name mtr;\n  nominal_voltage 240 V;\n}\nobject load {\n  name ld1;\n  nominal_voltage 240 V;\n  constant_power_A 10 kW;\n}\nobject overhead_line {\n  name l1;\n  from sub;\n  to mid;\n  length 0.5 mile;\n  configuration lc1;\n}\nobject transformer {\n  name t1;\n  from mid;\n  to mtr;\n  configuration tc1;\n}\nobject switch {\n  name sw1;\n  from mtr;\n  to ld1;\n  status CLOSED;\n}\nobject solar {\n  name pv1;\n  parent mtr;\n  rated_power 5 kW;\n}",
  },
  {
    id: "gtfs-example-1",
    title: "GTFS Example 1",
    category: "GTFS",
    lang: "gtfs",
    description: "GTFS (.gtfs) starter model",
    code: "# STOPS\nstop_id,stop_name,stop_lat,stop_lon\nS1,Terminal West,34.05,-118.25\nS2,Terminal East,34.07,-118.20\n\n# ROUTES\nroute_id,route_short_name,route_long_name,route_type\nR1,10,Crosstown,3\n\n# TRIPS\nroute_id,service_id,trip_id,shape_id\nR1,ALL,T1,SH1\n\n# STOP_TIMES\ntrip_id,arrival_time,departure_time,stop_id,stop_sequence,shape_dist_traveled\nT1,10:00:00,10:01:00,S1,1,0.0\nT1,10:30:00,10:31:00,S2,2,8000.0\n\n# VEHICLE\nmass 20000\nbattery 450\naux 12.0",
  },
  {
    id: "gtfs-example-2",
    title: "GTFS Example 2",
    category: "GTFS",
    lang: "gtfs",
    description: "GTFS (.gtfs) starter model",
    code: "# STOPS\nstop_id,stop_name,stop_lat,stop_lon\nS1,Terminal,37.7,-122.4\nS2,Center,37.8,-122.4\n\n# ROUTES\nroute_id,route_short_name,route_long_name,route_type\nR1,1,Express,3\n\n# TRIPS\nroute_id,service_id,trip_id,shape_id\nR1,WEEKDAY,T1,SH1\n\n# STOP_TIMES\ntrip_id,arrival_time,departure_time,stop_id,stop_sequence,shape_dist_traveled\nT1,08:00:00,08:00:30,S1,1,0.0\nT1,08:15:00,08:15:30,S2,2,3000.0",
  },
  {
    id: "gtsuite-example-1",
    title: "GTSUITE Example 1",
    category: "GTSUITE",
    lang: "gtsuite",
    description: "GTSUITE (.gtm) starter model",
    code: "MODEL: Turbo_I4_2L\nSPEED: 3500.0\nLAMBDA: 1.0\n\nCOMPONENTS:\n  INLET = environment_inlet (P = 101325, T = 298.15)\n  COMP = turbo_compressor (PR = 2.1, EFF = 0.77, MASS_FLOW = 0.16)\n  INTERCOOLER = intercooler (VOL = 0.005, DP = 0.04, EFF = 0.85)\n  PLENUM_IN = plenum (VOL = 0.004, P = 195000, T = 315)\n  RUNNER1 = intake_runner (D = 0.045, L = 0.32)\n  CYL1 = cylinder (BORE = 0.0825, STROKE = 0.0928, ROD = 0.144, CR = 9.8, ANCHOR = 15, DURATION = 45)\n  RUNNER_EXH1 = exhaust_runner (D = 0.038, L = 0.38)\n  PLENUM_EXH = plenum (VOL = 0.0028, P = 240000, T = 1050)\n  TURB = turbo_turbine (ER = 1.95, EFF = 0.73)\n  OUTLET = environment_outlet (P = 101325, T = 298.15)\n\nCONNECTIONS:\n  INLET.out -> COMP.in\n  COMP.out -> INTERCOOLER.in\n  INTERCOOLER.out -> PLENUM_IN.in\n  PLENUM_IN.port1 -> RUNNER1.in\n  RUNNER1.out -> CYL1.intake\n  CYL1.exhaust -> RUNNER_EXH1.in\n  RUNNER_EXH1.out -> PLENUM_EXH.port1\n  PLENUM_EXH.out -> TURB.in\n  TURB.out -> OUTLET.in",
  },
  {
    id: "gtsuite-example-2",
    title: "GTSUITE Example 2",
    category: "GTSUITE",
    lang: "gtsuite",
    description: "GTSUITE (.gtm) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<GTModel name="Modern_GDI_Engine">\n  <SimulationSettings duration="6.0" timeStep="0.00005" engineSpeed="4000" />\n  <Components>\n    <Component id="CYL1" kind="cylinder" bore="0.085" stroke="0.088" rodLength="0.142" compressionRatio="10.5">\n      <Combustion type="wiebe" anchorAngle="12.0" duration="42.0" exponent="2.1" />\n      <HeatTransfer type="woschni" wallTemperature="460.0" />\n    </Component>\n    <Component id="INTAKE_PIPE" kind="pipe" diameter="0.048" length="0.28" />\n  </Components>\n  <Connections>\n    <Connection from="INTAKE_PIPE" fromPort="out" to="CYL1" toPort="intake" />\n  </Connections>\n</GTModel>',
  },
  {
    id: "hdf4-example-1",
    title: "NCSA HDF4 Example 1",
    category: "NCSA HDF4",
    lang: "hdf4",
    description: "NCSA HDF4 (.hdf) starter model",
    code: '# NASA EOS-HDF MODIS Radiance Granule\nHDF4 MODIS_Granule VERSION="4.2"\n  ATTR Mission = "Terra"\n  ATTR Instrument = "MODIS"\n\n  SDS Radiance TYPE=FLOAT32 REF=10 UNIT="W/(m2.sr.um)"\n    DIM lines = 2\n    DIM pixels = 3\n    ATTR scale_factor = 0.01\n    ATTR add_offset = 0.5\n    ATTR _FillValue = -999\n    DATA [10.0, 20.5, 30.0, 40.5, 50.0, 60.5]\n  END\n\n  VDATA Telemetry CLASS="OrbitMeta" REF=20\n    FIELD timestamp : FLOAT64\n    FIELD mode : INT16\n    DATA [1000.25, 1]\n    DATA [1001.50, 2]\n  END\n\n  RASTER8 Quicklook WIDTH=2 HEIGHT=2 REF=30\n    DATA [0, 85, 170, 255]\n  END\n\n  VGROUP SwathRoot CLASS="SWATH" REF=40\n    MEMBER SDS Radiance\n    MEMBER VDATA Telemetry\n    MEMBER RASTER8 Quicklook\n  END\nEND',
  },
  {
    id: "hdf4-example-2",
    title: "NCSA HDF4 Example 2",
    category: "NCSA HDF4",
    lang: "hdf4",
    description: "NCSA HDF4 (.hdf) starter model",
    code: 'HDF4 BinaryTest VERSION="4.2"\n        SDS Temperature TYPE=FLOAT64 REF=10 UNIT="K"\n          DIM x = 2\n          DIM y = 3\n          DATA [273.15, 280.0, 290.5, 300.25, 310.75, 320.0]\n        END\n        SDS Counts TYPE=INT16 REF=11 UNIT="counts"\n          DIM n = 4\n          DATA [-10, 0, 42, 1024]\n        END\n        VDATA Meta CLASS="Sensor" REF=20\n          FIELD id : INT32\n          FIELD label : CHAR8\n          DATA [1, "A"]\n        END\n        VGROUP Root CLASS="EOS_GRID" REF=30\n          MEMBER SDS Temperature\n          MEMBER SDS Counts\n          MEMBER VDATA Meta\n        END\n      END',
  },
  {
    id: "hec-hms-example-1",
    title: "HEC-HMS Example 1",
    category: "HEC-HMS",
    lang: "hec-hms",
    description: "HEC-HMS (.basin) starter model",
    code: "Basin: Tenkiller Dam Basin\n  Last Modified Date: 12 January 2026\n  Unit System: Metric\nEnd:\n\nSubbasin: Illinois River Headwaters\n  Area: 145.2\n  Downstream: Reach 101\n  Loss: SCS\n  Transform: SCS\nEnd:\n\nSubbasin-Loss: Illinois River Headwaters\n  Curve Number: 76.5\n  Initial Abstraction: 15.6\n  Impervious: 5.2\nEnd:\n\nSubbasin-Transform: Illinois River Headwaters\n  Lag: 120.0\nEnd:\n\nSubbasin: Barren Fork\n  Area: 89.4\n  Downstream: Junction 1\n  Loss: SCS\n  Transform: SCS\nEnd:\n\nSubbasin-Loss: Barren Fork\n  Curve Number: 80.0\n  Initial Abstraction: 12.0\n  Impervious: 8.0\nEnd:\n\nReach: Reach 101\n  Downstream: Junction 1\n  Route: Muskingum\nEnd:\n\nReach-Route: Reach 101\n  Muskingum K: 2.5\n  Muskingum X: 0.25\n  Subreaches: 3\nEnd:\n\nJunction: Junction 1\n  Downstream: Tenkiller Reservoir\nEnd:\n\nReservoir: Tenkiller Reservoir\n  Downstream: Basin Outlet\nEnd:\n\nSink: Basin Outlet\nEnd:",
  },
  {
    id: "hec-hms-example-2",
    title: "HEC-HMS Example 2",
    category: "HEC-HMS",
    lang: "hec-hms",
    description: "HEC-HMS (.basin) starter model",
    code: "Basin: Test Basin\n  Unit System: Metric\nEnd:\n\nSubbasin: Sub1\n  Area: 25.0\n  Downstream: Reach1\nEnd:\n\nReach: Reach1\n  Downstream: Jnc1\nEnd:\n\nJunction: Jnc1\n  Downstream: Out1\nEnd:\n\nSink: Out1\nEnd:",
  },
  {
    id: "hec-ras-example-1",
    title: "HEC-RAS Example 1",
    category: "HEC-RAS",
    lang: "hec-ras",
    description: "HEC-RAS (.g01) starter model",
    code: "Geom Title=Columbia River Reach 1\nProgram Version=6.3.1\nRiver Reach=Columbia,ReachA\nReach XY=3\n0, 1000\n500, 1500\n1000, 2000\n\nType RM CEM CS= 1 ,1000    ,        ,\nNode Last Edited Time=2024-01-01\nDESCRIPTION=Upstream Boundary Cross Section\nStation Elevation Data= 5\n0, 110  25, 98  50, 92  75, 98  100, 110\nCross Section Reach Lengths and Manning Values=\n250, 250, 250, 3, 0.045, 0.035, 0.045, 0, 0\nBank Sta=25,75\nExp/Contr=0.1,0.3\n\nType RM CEM CS= 1 ,750     ,        ,\nDESCRIPTION=Middle Cross Section\nStation Elevation Data= 5\n0, 108  20, 96  50, 90  80, 96  100, 108\nCross Section Reach Lengths and Manning Values=\n250, 250, 250, 3, 0.045, 0.035, 0.045, 0, 0\nBank Sta=20,80\n\nType RM CEM CS= 2 ,500     ,        ,\nInline Structure\nWeir Data= 95, 60, 1.44",
  },
  {
    id: "hec-ras-example-2",
    title: "HEC-RAS Example 2",
    category: "HEC-RAS",
    lang: "hec-ras",
    description: "HEC-RAS (.g01) starter model",
    code: "Flow Title=100-Year Flood Run\nBoundary for River Reach & Node=Columbia,ReachA,1000\nBoundary Type=Flow Hydrograph\nHydrograph Data= 3\n0, 150  12, 450  24, 180\n\nBoundary for River Reach & Node=Columbia,ReachA,750\nBoundary Type=Normal Depth\nFriction Slope=0.0015",
  },
  {
    id: "hec1-example-1",
    title: "SCS Unit Hydrograph Watershed",
    category: "HEC-1",
    lang: "hec1",
    description: "HEC-1 (.hec1) starter model",
    code: "ID   WATERSHED MODEL 1 - URBAN BASIN\nIT   15   01JAN2025   0000   48\nIO   5\nKK   SUB1\nKM   RUNOFF FROM SUBBASIN 1\nBA   2.45\nPB   4.20\nLS   0   78\nUD   0.85\nKK   OUTLET\nKM   COMBINE HYDROGRAPHS\nHC   1\nZZ",
  },
  {
    id: "hec1-example-2",
    title: "Muskingum Channel Routing",
    category: "HEC-1",
    lang: "hec1",
    description: "HEC-1 (.hec1) starter model",
    code: "ID   RIVER REACH MUSKINGUM ROUTING\nIT   30   01MAR2025   0600   36\nKK   REACH1\nKM   ROUTE THROUGH MAIN CHANNEL\nRM   2   1.50   0.20\nKK   OUT\nHC   1\nZZ",
  },
  {
    id: "hec2-example-1",
    title: "Steady-State Backwater Profile",
    category: "HEC-2",
    lang: "hec2",
    description: "HEC-2 (.hc2) starter model",
    code: "T1   HEC-2 WATER SURFACE PROFILE EXAMPLE\nT2   TRAPEZOIDAL CHANNEL REACH\nJ1   0   2   0   0   0   0   0   0   0   1250\nNC   0.04   0.04   0.03   0.1   0.3\nX1   100   4   100   140   0   0   0\nGR   10.0   90   2.0   100   2.0   140   10.0   150\nX1   200   4   100   140   500   500   500\nGR   10.5   90   2.5   100   2.5   140   10.5   150\nEJ",
  },
  {
    id: "hec2-example-2",
    title: "Bridge Pier Constriction Reach",
    category: "HEC-2",
    lang: "hec2",
    description: "HEC-2 (.hc2) starter model",
    code: "T1   BRIDGE HYDRAULICS CROSS SECTION\nJ1   0   1   0   0   0   0   0   0   0   2400\nNC   0.045   0.045   0.035   0.3   0.5\nX1   500   5   110   150   250   250   250\nGR   12.0   80   3.0   110   1.0   130   3.0   150   12.0   180\nSB   1.2   2.0   0.0   0.0   0.0   2   10.0   12.0\nEJ",
  },
  {
    id: "ibis-example-1",
    title: "IBIS Example 1",
    category: "IBIS",
    lang: "ibis",
    description: "IBIS (.ibs) starter model",
    code: "[IBIS Ver] 3.2\n[File Name] sample_parser.ibs\n[File Rev] 1.0\n[Date] November 9, 2026\n\n[Component] TEST_CHIP\n[Manufacturer] ModelScript Microelectronics\n[Package]\n| variable   typ          min          max\nR_pkg        0.1500       0.0800       0.2500\nL_pkg        3.200nH      1.500nH      5.000nH\nC_pkg        1.200pF      0.600pF      2.000pF\n\n[Pin] signal_name model_name R_pin L_pin C_pin\n1     VDD         POWER\n2     VSS         GND\n3     DATA_OUT    LVCMOS_OUT\n4     DATA_IN     LVCMOS_IN\n\n[Model] LVCMOS_OUT\nModel_type Output\nPolarity Non-Inverting\nC_comp 2.5pF 1.8pF 3.2pF\n[Voltage Range] 3.3V 3.0V 3.6V\n\n[Pulldown]\n| Voltage   I(typ)       I(min)       I(max)\n-3.300      -0.0800      -0.0500      -0.1200\n 0.000       0.0000       0.0000       0.0000\n 0.400       0.0160       0.0100       0.0240\n 3.300       0.0500       0.0350       0.0700\n\n[Pullup]\n| Voltage   I(typ)       I(min)       I(max)\n-3.300      -0.0700      -0.0450      -0.1000\n 0.000       0.0000       0.0000       0.0000\n 0.400       0.0150       0.0090       0.0220\n 3.300       0.0480       0.0320       0.0650\n\n[GND Clamp]\n-1.000      -0.0500      -0.0300      -0.0800\n 0.000       0.0000       0.0000       0.0000\n 3.300       0.0000       0.0000       0.0000\n\n[Ramp]\ndV/dt_r 1.2V/0.8ns 0.9V/1.0ns 1.5V/0.6ns\ndV/dt_f 1.2V/0.8ns 0.9V/1.0ns 1.5V/0.6ns\nR_load 50\n\n[Model] LVCMOS_IN\nModel_type Input\nC_comp 1.5pF 1.0pF 2.0pF\n[Voltage Range] 3.3V 3.0V 3.6V\nVinl = 0.8V\nVinh = 2.0V\n\n[End]",
  },
  {
    id: "ibis-example-2",
    title: "IBIS Example 2",
    category: "IBIS",
    lang: "ibis",
    description: "IBIS (.ibs) starter model",
    code: "[IBIS Ver] 3.2\n[Component] DAE_CHIP\n[Package]\nR_pkg 0.15 0.08 0.25\nL_pkg 2.0nH 1.0nH 3.0nH\nC_pkg 1.0pF 0.5pF 1.5pF\n[Pin]\n1 DATA_OUT DRV_OUT\n\n[Model] DRV_OUT\nModel_type Output\nC_comp 1.5pF 1.0pF 2.0pF\n[Voltage Range] 3.3V 3.0V 3.6V\n[Pulldown]\n-3.3 -0.050 -0.030 -0.070\n 0.0  0.000  0.000  0.000\n 0.4  0.015  0.010  0.020\n 3.3  0.045  0.030  0.060\n[Pullup]\n-3.3 -0.050 -0.030 -0.070\n 0.0  0.000  0.000  0.000\n 0.4  0.015  0.010  0.020\n 3.3  0.045  0.030  0.060\n[Ramp]\ndV/dt_r 1.0V/1.0ns 0.8V/1.2ns 1.2V/0.8ns\ndV/dt_f 1.0V/1.0ns 0.8V/1.2ns 1.2V/0.8ns\nR_load 50\n[End]",
  },
  {
    id: "iec104-example-1",
    title: "IEC104 Example 1",
    category: "IEC104",
    lang: "iec104",
    description: "IEC104 (.iec104) starter model",
    code: "station North_RTU ca=101 oa=1 port=2404 k=12 w=8 t1=15 t2=10\npoint 1001 M_SP_TB_1 Breaker_52A init=1\npoint 2001 M_ME_TF_1 Bus_kV units=kV scale=1.0 offset=0.0 deadband=0.2 init=138.0",
  },
  {
    id: "iec104-example-2",
    title: "IEC104 Example 2",
    category: "IEC104",
    lang: "iec104",
    description: "IEC104 (.iec104) starter model",
    code: "station RTU1 ca=1\npoint 1001 M_SP_TB_1 Breaker_52A init=1\npoint 2001 M_ME_TF_1 Bus_kV units=kV scale=1.0 init=138.0",
  },
  {
    id: "ieee-cdf-example-1",
    title: "IEEE CDF Example 1",
    category: "IEEE CDF",
    lang: "ieee-cdf",
    description: "IEEE CDF (.cdf) starter model",
    code: '01/01/73 TEST 100.0 1973 S FREE_FORMAT_CASE\nBUS DATA FOLLOWS\n1 "Slack Bus" 1 1 3 1.05 0.0 0.0 0.0 100.0 0.0 230.0 1.05 0.0 0.0 0.0 0.0 0\n2 "Load Bus" 1 1 0 1.00 0.0 80.0 20.0 0.0 0.0 230.0 0.0 0.0 0.0 0.0 0.0 0\n-999\nBRANCH DATA FOLLOWS\n1 2 1 1 1 0 0.01 0.05 0.02 150 150 150 0 0 0.0 0.0\n-999\nTIE LINES FOLLOWS\n1 1 2 2 1\n-999\nEND OF DATA',
  },
  {
    id: "ieee-cdf-example-2",
    title: "IEEE CDF Example 2",
    category: "IEEE CDF",
    lang: "ieee-cdf",
    description: "IEEE CDF (.cdf) starter model",
    code: "(POWERFLOW, CASEID=BPA_ALL_CARDS, MVA_BASE=100.0)\nC  Test all BPA card types\nBS SWING 230.0 V=1.05 ANG=0.0\nBQ PV1   230.0 PG=50.0 QMAX=60.0 QMIN=-30.0 V=1.02\nBE PV2   115.0 PG=30.0 QMAX=40.0 QMIN=-20.0 V=1.01\nB  LOAD1 115.0 PL=70.0 QL=25.0\nL  SWING PV1   1 R=0.01 X=0.05 B2=0.01\nT  PV1   PV2   1 R=0.00 X=0.10 TAP=0.98 SHIFT=2.5\nE  PV2   LOAD1 1 R=0.02 X=0.08 B=0.02\nR  PV1   PV2   TMAX=1.10 TMIN=0.90 STEP=0.0125\n(END)",
  },
  {
    id: "iges-example-1",
    title: "IGES Example 1",
    category: "IGES",
    lang: "iges",
    description: "IGES (.igs) starter model",
    code: "ModelScript IGES 5.3 Example                                            S      1\n1H,,1H;,7HPART_01,10HPART_01.IGS,11HModelScript,3H1.0,32,38,6,308,15,  G      1\n7HPART_01,1.0,2,2HMM,1,0.01,13H20250101.0000,1E-5,100.0,6HAuthor,       G      2\n11HModelScript,11,0,13H20250101.0000;                                G      3\n     110       1       0       0       0       0       0       000000001D      1\n     110       0       0       1       0                               D      2\n110,0.0,0.0,0.0,100.0,50.0,0.0;                                        1P      1\nS      1G      3D      2P      1                                        T      1",
  },
  {
    id: "iges-example-2",
    title: "IGES Example 2",
    category: "IGES",
    lang: "iges",
    description: "IGES (.igs) starter model",
    code: "ModelScript IGES Circle                                                 S      1\n1H,,1H;,6HCIRCLE,10HCIRCLE.IGS,11HModelScript,3H1.0,32,38,6,308,15,;   G      1\n     100       1       0       0       0       0       0       000000001D      1\n     100       0       0       1       0                               D      2\n100,0.0,0.0,0.0,25.0,0.0,25.0,0.0;                                     1P      1\nS      1G      1D      2P      1                                        T      1",
  },
  {
    id: "igtl-example-1",
    title: "IGTL Example 1",
    category: "IGTL",
    lang: "igtl",
    description: "IGTL (.igtl.json) starter model",
    code: '<PlusConfiguration version="2.1">\n  <DataCollection StartupDelaySec="1.0">\n    <DeviceSet Name="SurgicalNavigationSet" Description="NDI Polaris Optical Tracker + Ultrasound">\n      <Device Id="TrackerDevice" Type="PolarisTracker" AcquisitionRate="60" ToolReferenceFrame="Tracker">\n        <DataSources>\n          <DataSource Type="Tool" Id="Stylus" PortName="0" BufferSize="150"/>\n          <DataSource Type="Tool" Id="Reference" PortName="1" BufferSize="150"/>\n        </DataSources>\n        <OutputChannels>\n          <OutputChannel Id="TrackerStream"/>\n        </OutputChannels>\n      </Device>\n    </DeviceSet>\n  </DataCollection>\n  <CoordinateDefinitions>\n    <Transform From="StylusTip" To="Stylus"\n      Matrix="1 0 0 0  0 1 0 0  0 0 1 150.0  0 0 0 1"\n      Error="0.42" Date="2026.01.15"/>\n    <Transform From="Stylus" To="Tracker"\n      Matrix="1 0 0 10.0  0 1 0 20.0  0 0 1 30.0  0 0 0 1"\n      Error="0.18"/>\n    <Transform From="Tracker" To="Reference"\n      Matrix="1 0 0 5.0  0 1 0 -10.0  0 0 1 40.0  0 0 0 1"\n      Error="0.22"/>\n  </CoordinateDefinitions>\n  <PlusOpenIGTLinkServer MaxNumberOfIgtlMessagesToSend="5" ListeningPort="18944" OutputChannelId="TrackerStream">\n    <DefaultClientInfo>\n      <MessageTypes>\n        <Message Type="TRANSFORM"/>\n      </MessageTypes>\n      <TransformNames>\n        <Transform Name="StylusTipToReference"/>\n      </TransformNames>\n    </DefaultClientInfo>\n  </PlusOpenIGTLinkServer>\n  <FiducialRegistration FLE="0.5" FRE="0.45" TRE="0.62" Target="20 15 30">\n    <Fiducial Position="-50 -50 0"/>\n    <Fiducial Position="50 -50 0"/>\n    <Fiducial Position="50 50 0"/>\n    <Fiducial Position="-50 50 0"/>\n  </FiducialRegistration>\n</PlusConfiguration>',
  },
  {
    id: "igtl-example-2",
    title: "IGTL Example 2",
    category: "IGTL",
    lang: "igtl",
    description: "IGTL (.igtl.json) starter model",
    code: '<OpenIGTLinkStream>\n      <IgtlMessage Type="TRANSFORM" DeviceName="ProbeToTracker" Matrix="1 0 0 12.5  0 1 0 -4.0  0 0 1 88.0  0 0 0 1" Error="0.3"/>\n    </OpenIGTLinkStream>',
  },
  {
    id: "ihex-example-1",
    title: "8051 / AVR Firmware Flash Image",
    category: "Intel HEX",
    lang: "ihex",
    description: "Intel HEX (.hex) starter model",
    code: ":100000000C9434000C943E000C943E000C943E007C\n:100010000C943E000C943E000C943E000C943E0068\n:1000200011241FBECFEFD8E0DEBFCDBF11E0A0E09A\n:040030000C9400003A\n:00000001FF",
  },
  {
    id: "ihex-example-2",
    title: "ARM Cortex-M Extended Linear Address",
    category: "Intel HEX",
    lang: "ihex",
    description: "Intel HEX (.hex) starter model",
    code: ":020000040800F2\n:1000000000100020D1000008D9000008DB000008B4\n:10001000DD000008DF000008E10000080000000041\n:04000005080000D11E\n:00000001FF",
  },
  {
    id: "irig106-example-1",
    title: "IRIG 106 Example 1",
    category: "IRIG 106",
    lang: "irig106",
    description: "IRIG 106 (.tmats) starter model",
    code: "COMMENT:Flight Test Telemetry Configuration;\nG\\\\PN:X_15_FLIGHT_042;\nG\\\\TA:X15_SHIP_3;\nG\\\\106:04;\nG\\\\DSI-1:PCM_SOURCE_1;\nG\\\\DST-1:RF;\nT-1\\\\ID:TX_SBAND;\nT-1\\\\RF1:2250.5;\nT-1\\\\RF2:1000;\nT-1\\\\RF4:PCM/FM;\nM-1\\\\ID:MUX_1;\nM-1\\\\BB1:PCM;\nM-1\\\\BB2:FM;\nM-1\\\\BB\\\\DLN:PCM_LINK_1;\nP-1\\\\DLN:PCM_LINK_1;\nP-1\\\\D1:128000;\nP-1\\\\D2:NRZ-L;\nP-1\\\\F1:16;\nP-1\\\\F2:M;\nP-1\\\\F3:NO;\nP-1\\\\MF\\\\N:4;\nP-1\\\\MF1:6;\nP-1\\\\MF2:128;\nP-1\\\\MF3:FPT;\nP-1\\\\MF4:FE6B2840;\nD-1\\\\DLN:PCM_LINK_1;\nD-1\\\\MLN-1:PRIMARY_LIST;\nD-1\\\\MN-1-1:PITCH_RATE;\nD-1\\\\WP-1-1:1;\nD-1\\\\WI-1-1:2;\nD-1\\\\MN-1-2:CHAMBER_P;\nD-1\\\\WP-1-2:2;\nD-1\\\\FP-1-2:1;\nD-1\\\\FI-1-2:2;\nC-1\\\\DCN:PITCH_RATE;\nC-1\\\\MN1:Pitch Angular Rate;\nC-1\\\\MN3:DEG/S;\nC-1\\\\BFM:UNS;\nC-1\\\\DCT:COE;\nC-1\\\\CO-0:-100.0;\nC-1\\\\CO-1:0.0030517578125;\nC-2\\\\DCN:CHAMBER_P;\nC-2\\\\MN3:PSI;\nC-2\\\\DCT:PRS;\nC-2\\\\PS1-1:0;\nC-2\\\\PS2-1:0;\nC-2\\\\PS1-2:4095;\nC-2\\\\PS2-2:1000;",
  },
  {
    id: "irig106-example-2",
    title: "IRIG 106 Example 2",
    category: "IRIG 106",
    lang: "irig106",
    description: "IRIG 106 (.tmats) starter model",
    code: "G\\\\PN:IRIG106_BENCHMARK_01;\nP-1\\\\DLN:PCM_BENCH;\nP-1\\\\D1:512000;\nP-1\\\\F1:16;\nP-1\\\\MF\\\\N:8;\nP-1\\\\MF1:30;\nP-1\\\\MF2:512;\nP-1\\\\MF4:FE6B2840;\nD-1\\\\DLN:PCM_BENCH;\nD-1\\\\MN-1-1:ACCEL_X;\nD-1\\\\WP-1-1:1;\nD-1\\\\WI-1-1:10;\nD-1\\\\MN-1-2:GYRO_Y;\nD-1\\\\WP-1-2:2;\nD-1\\\\MN-1-3:PRESS_COMB;\nD-1\\\\WP-1-3:3;\nD-1\\\\FP-1-3:1;\nD-1\\\\FI-1-3:2;\nD-1\\\\MN-1-4:TEMP_ENG;\nD-1\\\\WP-1-4:3;\nD-1\\\\FP-1-4:2;\nD-1\\\\FI-1-4:4;\nD-1\\\\MN-1-5:BATT_V;\nD-1\\\\WP-1-5:3;\nD-1\\\\FP-1-5:4;\nD-1\\\\FI-1-5:8;\nC-1\\\\DCN:ACCEL_X;\nC-1\\\\MN3:G;\nC-1\\\\BFM:TWO;\nC-1\\\\DCT:COE;\nC-1\\\\CO-0:-12.5;\nC-1\\\\CO-1:0.0045;\nC-1\\\\CO-2:-1.25e-7;\nC-1\\\\CO-3:3.5e-12;\nC-2\\\\DCN:GYRO_Y;\nC-2\\\\MN3:DEG/S;\nC-2\\\\DCT:COE;\nC-2\\\\CO-0:-200.0;\nC-2\\\\CO-1:0.006103515625;\nC-3\\\\DCN:PRESS_COMB;\nC-3\\\\MN3:PSI;\nC-3\\\\DCT:COE;\nC-3\\\\CO-0:14.696;\nC-3\\\\CO-1:0.125;\nC-4\\\\DCN:TEMP_ENG;\nC-4\\\\MN3:DEG C;\nC-4\\\\DCT:COE;\nC-4\\\\CO-0:-40.0;\nC-4\\\\CO-1:0.025;\nC-5\\\\DCN:BATT_V;\nC-5\\\\MN3:V;\nC-5\\\\DCT:COE;\nC-5\\\\CO-0:0.0;\nC-5\\\\CO-1:0.008;",
  },
  {
    id: "iucr-cif-example-1",
    title: "IUCr CIF Example 1",
    category: "IUCr CIF",
    lang: "iucr-cif",
    description: "IUCr CIF (.cif) starter model",
    code: "# Header comment\ndata_test_block\n_publ_author_name 'O'Brien, J.'\n_publ_section_title \"Crystal Structure of SiO2\"\n_audit_creation_method\n;\nGenerated by ModelScript\nMulti-line semicolon text field\n;\n_cell_length_a 5.4310(2)\n_cell_length_b 5.4310(2)\n_cell_length_c 5.4310(2)\n_cell_angle_alpha 90\n_cell_angle_beta ?\n_cell_angle_gamma .\n\nloop_\n_atom_site_label\n_atom_site_type_symbol\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nSi1 Si 0.0 0.0 0.0",
  },
  {
    id: "iucr-cif-example-2",
    title: "IUCr CIF Example 2",
    category: "IUCr CIF",
    lang: "iucr-cif",
    description: "IUCr CIF (.cif) starter model",
    code: "data_silicon\n_cell_length_a   5.4309\n_cell_length_b   5.4309\n_cell_length_c   5.4309\n_cell_angle_alpha 90.0\n_cell_angle_beta  90.0\n_cell_angle_gamma 90.0\n_symmetry_space_group_name_H-M 'F d -3 m'\nloop_\n_atom_site_label\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nSi1 0.0000 0.0000 0.0000",
  },
  {
    id: "jcamp-dx-example-1",
    title: "JCAMP-DX Example 1",
    category: "JCAMP-DX",
    lang: "jcamp-dx",
    description: "JCAMP-DX (.jdx) starter model",
    code: "##TITLE=Acetone FTIR Spectrum\n##JCAMP-DX=4.24\n##DATA TYPE=INFRARED SPECTRUM\n##ORIGIN=ModelScript Cleanroom Lab\n##OWNER=PUBLIC DOMAIN\n##XUNITS=1/CM\n##YUNITS=ABSORBANCE\n##FIRSTX=1750\n##LASTX=1700\n##NPOINTS=6\n##XFACTOR=1\n##YFACTOR=0.01\n$$ Carbonyl C=O stretch region\n##XYDATA=(X++(Y..Y))\n1750 10 25 85 110 40 12\n##END=",
  },
  {
    id: "jcamp-dx-example-2",
    title: "JCAMP-DX Example 2",
    category: "JCAMP-DX",
    lang: "jcamp-dx",
    description: "JCAMP-DX (.jdx) starter model",
    code: "##TITLE=Methane EI-MS\n##JCAMP-DX=5.00\n##DATA TYPE=MASS SPECTRUM\n##XUNITS=M/Z\n##YUNITS=RELATIVE ABUNDANCE\n##NPOINTS=4\n##PEAK TABLE=(XY..XY)\n12, 3.8; 14, 20.4; 15, 88.8; 16, 100.0\n##END=",
  },
  {
    id: "jedec-example-1",
    title: "22V10 PAL Fuse Map (QF20)",
    category: "JEDEC JESD3",
    lang: "jedec",
    description: "JEDEC JESD3 (.jed) starter model",
    code: "JEDEC PAL22V10 FUSE MAP*\nQF0020*\nF0*\nL0000 1010101010*\nL0010 0101010101*\nC05A5*",
  },
  {
    id: "jedec-example-2",
    title: "16V8 GAL Combinational Logic",
    category: "JEDEC JESD3",
    lang: "jedec",
    description: "JEDEC JESD3 (.jed) starter model",
    code: "GAL16V8 DECODER*\nQP20* QF0016*\nG0* F0*\nL0000 11110000*\nL0008 00001111*\nC00F0*",
  },
  {
    id: "jsbsim-example-1",
    title: "JSBSIM Example 1",
    category: "JSBSIM",
    lang: "jsbsim",
    description: "JSBSIM (.jsbsim) starter model",
    code: '<fdm_config name="C172" version="2.0">\n  <metrics>\n    <wingarea unit="FT2">174.0</wingarea>\n    <wingspan unit="FT">35.8</wingspan>\n    <chord unit="FT">4.9</chord>\n  </metrics>\n  <mass_balance>\n    <emptywt unit="LBS">1500</emptywt>\n  </mass_balance>\n</fdm_config>',
  },
  {
    id: "jsbsim-example-2",
    title: "JSBSIM Example 2",
    category: "JSBSIM",
    lang: "jsbsim",
    description: "JSBSIM (.jsbsim) starter model",
    code: '<fdm_config name="F16" version="2.0">\n  <metrics>\n    <wingarea unit="FT2">300.0</wingarea>\n    <wingspan unit="FT">30.0</wingspan>\n    <chord unit="FT">11.32</chord>\n  </metrics>\n  <aerodynamics>\n    <axis name="LIFT" />\n    <axis name="DRAG" />\n  </aerodynamics>\n</fdm_config>',
  },
  {
    id: "kicad-example-1",
    title: "KICAD Example 1",
    category: "KICAD",
    lang: "kicad",
    description: "KICAD (.kicad_pcb) starter model",
    code: '(kicad_sch\n  (version 20231120)\n  (lib_symbols\n    (symbol "Device:R"\n      (symbol "R_1_1"\n        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))\n        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))\n      )\n    )\n  )\n  (symbol (lib_id "Device:R") (at 50 50 0)\n    (property "Reference" "R1")\n    (property "Value" "10k")\n    (property "Footprint" "Resistor_SMD:R_0603")\n  )\n  (symbol (lib_id "Device:R") (at 70 50 0)\n    (property "Reference" "R2")\n    (property "Value" "4.7k")\n    (property "Footprint" "Resistor_SMD:R_0603")\n  )\n  (label "VCC" (at 50 46.19 0))\n  (label "GND" (at 50 53.81 0))\n)',
  },
  {
    id: "kicad-example-2",
    title: "KICAD Example 2",
    category: "KICAD",
    lang: "kicad",
    description: "KICAD (.kicad_pcb) starter model",
    code: '(kicad_pcb\n  (version 20240108)\n  (net 0 "")\n  (net 1 "VCC")\n  (net 2 "GND")\n  (footprint "Resistor_SMD:R_0805"\n    (layer "F.Cu")\n    (at 20 20)\n    (property "Reference" "R1")\n    (property "Value" "22k")\n    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))\n    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))\n  )\n  (footprint "Capacitor_SMD:C_0603"\n    (layer "F.Cu")\n    (at 40 20)\n    (property "Reference" "C99")\n    (property "Value" "100nF")\n  )\n  (segment (start 19.2 20) (end 30 20) (width 0.35) (layer "F.Cu") (net 2))\n)',
  },
  {
    id: "landgem-example-1",
    title: "LANDGEM Example 1",
    category: "LANDGEM",
    lang: "landgem",
    description: "LANDGEM (.landgem) starter model",
    code: 'SITE "NorthValleyFill"\n  OPEN 2015\n  CLOSE 2040\n  L0 120.0\n  K 0.05\n  METHANE_PERCENT 55.0\n\nWASTE_ACCEPTANCE\n  2015 100000\n  2016 110000\n  2017 120000\n\nDIGESTER "Digester_Alpha"\n  VOLUME 3000.0\n  TEMPERATURE 38.0\n  HRT 18.0\n  FEED_COD 40.0\n  PH 7.2\n\nDIGESTER "Digester_Beta"\n  VOLUME 2500.0\n  TEMPERATURE 36.0\n  HRT 22.0\n  FEED_COD 48.0\n  PH 7.5',
  },
  {
    id: "landgem-example-2",
    title: "LANDGEM Example 2",
    category: "LANDGEM",
    lang: "landgem",
    description: "LANDGEM (.landgem) starter model",
    code: 'SITE "ValidSite"\n  OPEN 2010\n  CLOSE 2030\n  L0 100.0\n  K 0.04\n  NMOC 500\n\nWASTE_ACCEPTANCE\n  2010 50000\n  2011 55000\n\nDIGESTER "ValidDigester"\n  VOLUME 2000.0\n  TEMPERATURE 37.0\n  HRT 20.0\n  FEED_COD 40.0\n  PH 7.2',
  },
  {
    id: "las-example-1",
    title: "LAS Example 1",
    category: "LAS",
    lang: "las",
    description: "LAS (.las) starter model",
    code: "~VERSION INFORMATION\n VERS.                          2.0 : CWLS LOG ASCII STANDARD - VERSION 2.0\n WRAP.                          NO  : ONE LINE PER DEPTH STEP\n~WELL INFORMATION\n STRT.M                       1000.0 : START DEPTH\n STOP.M                       1001.5 : STOP DEPTH\n STEP.M                          0.5 : STEP\n NULL.                       -999.25 : NULL VALUE\n WELL.                      TEST-01  : WELL NAME\n~CURVE INFORMATION\n DEPT.M                              : DEPTH\n GR  .GAPI                           : GAMMA RAY\n RHOB.G/C3                           : BULK DENSITY\n NPHI.V/V                            : NEUTRON POROSITY\n~PARAMETER INFORMATION\n BHT .DEGC                      78.5 : BOTTOM HOLE TEMP\n~OTHER\n Sample synthetic carbonate interval\n~ASCII\n 1000.0  45.0  2.40  0.18\n 1000.5  55.0 -999.25 0.21\n 1001.0  65.0  2.55  0.14\n 1001.5  75.0  2.60  0.12",
  },
  {
    id: "las-example-2",
    title: "LAS Example 2",
    category: "LAS",
    lang: "las",
    description: "LAS (.las) starter model",
    code: "~V\n VERS. 1.2 : CWLS 1.2\n WRAP. YES : WRAPPED LINES\n~W\n NULL. -999.25 : NULL VALUE\n~C\n DEPT.M : DEPTH\n GR.GAPI : GAMMA RAY\n RHOB.G/C3 : BULK DENSITY\n~A\n 2000.0\n 30.0 2.45\n 2000.5 40.0\n 2.50",
  },
  {
    id: "lps-example-1",
    title: "LPS Example 1",
    category: "LPS",
    lang: "lps",
    description: "LPS (.lps) starter model",
    code: '<?xml version="1.0" encoding="utf-8"?>\n<PipelineStudio id="study_texas_trunk" title="Texas Gulf Coast Gas Trunkline" simulationType="TGNET">\n  <Nodes>\n    <Node name="Hub_Supply" type="SUPPLY" elevation="10m" pressure="75.0bar" flow="120.0" />\n    <Node name="Mid_Compressor_Suction" type="JUNCTION" elevation="25m" />\n    <Node name="Mid_Compressor_Discharge" type="JUNCTION" elevation="25m" />\n    <Node name="City_Gate_Delivery" type="DELIVERY" elevation="5m" minDeliveryPressure="35.0bar" flow="120.0" />\n  </Nodes>\n  <Pipes>\n    <Pipe name="Line_101" from="Hub_Supply" to="Mid_Compressor_Suction" length="80.0km" diameter="30inch" roughness="0.000045m" maop="95.0bar" />\n    <Pipe name="Line_102" from="Mid_Compressor_Discharge" to="City_Gate_Delivery" length="110.0km" diameter="30inch" roughness="0.000045m" maop="95.0bar" />\n  </Pipes>\n  <Compressors>\n    <Compressor name="Station_A" from="Mid_Compressor_Suction" to="Mid_Compressor_Discharge" type="CENTRIFUGAL" power="22000000" maxRatio="1.8" efficiency="0.84" mode="DISCHARGE_PRESSURE" setpoint="85.0bar" status="RUNNING" />\n  </Compressors>\n  <GasComposition ch4="0.91" c2h6="0.05" c3h8="0.018" co2="0.008" n2="0.014" h2="0.05" ghv="39.2" />\n  <SimulationControls startTime="0" endTime="86400" timeStep="60" eos="AGA8" steadyStateFirst="true" />\n</PipelineStudio>',
  },
  {
    id: "lps-example-2",
    title: "LPS Example 2",
    category: "LPS",
    lang: "lps",
    description: "LPS (.lps) starter model",
    code: 'CASE GulfCoastDeck TITLE "Gulf Coast Gas Deck"\nSIMULATION TGNET\nNODE Node_Inlet TYPE SUPPLY ELEVATION 15m PRESSURE 70.0bar FLOW 80.0\nNODE Node_Junction TYPE JUNCTION ELEVATION 20m\nNODE Node_Outlet TYPE DELIVERY ELEVATION 10m MINP 30.0bar FLOW 80.0\nPIPE Main_Trunk FROM Node_Inlet TO Node_Junction LENGTH 60km DIAMETER 24in ROUGHNESS 0.000045 MAOP 100bar\nPIPE Distribution_Branch FROM Node_Junction TO Node_Outlet LENGTH 45km DIAMETER 20in ROUGHNESS 0.000045 MAOP 80bar\nCOMPOSITION CH4 0.93 C2H6 0.04 C3H8 0.01 CO2 0.01 N2 0.01 H2 0.02\nINTEGRATION START 0 END 43200 DT 30 EOS AGA8',
  },
  {
    id: "lsdyna-example-1",
    title: "LS-DYNA Example 1",
    category: "LS-DYNA",
    lang: "lsdyna",
    description: "LS-DYNA (.k) starter model",
    code: "*KEYWORD\n$ Comment line before title\n*TITLE\n1D Steel Bar Explicit Dynamics\n*NODE\n$# nid, x, y, z, tc, rc\n1, 0.0, 0.0, 0.0, 7, 7\n2, 0.5, 0.0, 0.0, 0, 0\n3, 1.0, 0.0, 0.0, 0, 0\n*ELEMENT_BEAM\n1, 1, 1, 2, 0\n2, 1, 2, 3, 0\n*PART\nSteel Bar\n1, 1, 1, 0, 0, 0, 0, 0\n*SECTION_BEAM\n1, 3, 1.0\n0.001, 0.0, 0.0, 0.0\n*MAT_ELASTIC\n1, 7850.0, 2.1e11, 0.3\n*SET_NODE_LIST\n10\n1\n*BOUNDARY_SPC_SET\n10, 0, 1, 1, 1, 1, 1, 1\n*BOUNDARY_SPC_NODE\n2, 0, 0, 1, 1, 0, 0, 0\n*INITIAL_VELOCITY\n0, 0, 0\n5.0, 0.0, 0.0, 0.0, 0.0, 0.0\n*DEFINE_CURVE\n1, 0, 1.0, 1.0, 0.0, 0.0\n0.0, 1.0\n0.01, 0.0\n*LOAD_NODE_POINT\n3, 1, 1, 1000.0\n*CONTROL_TERMINATION\n0.005, 0, 0.0, 0.0, 0.0\n*CONTROL_TIMESTEP\n0.0, 0.9, 0, 0.0, 0.0\n*DATABASE_GLSTAT\n1.0e-5, 0, 0, 1\n*END",
  },
  {
    id: "lsdyna-example-2",
    title: "LS-DYNA Example 2",
    category: "LS-DYNA",
    lang: "lsdyna",
    description: "LS-DYNA (.k) starter model",
    code: "*KEYWORD\n*TITLE\nFixed Column Shell & Solid Deck\n*NODE\n       1             0.0             0.0             0.0       0       0\n       2             1.0             0.0             0.0       0       0\n       3             1.0             1.0             0.0       0       0\n       4             0.0             1.0             0.0       0       0\n       5             0.0             0.0             1.0       0       0\n       6             1.0             0.0             1.0       0       0\n       7             1.0             1.0             1.0       0       0\n       8             0.0             1.0             1.0       0       0\n*ELEMENT_SOLID\n       1       1       1       2       3       4       5       6       7       8\n*ELEMENT_SHELL\n       2       2       1       2       3       4\n*PART\nSolid Cube\n         1         1         1         0         0         0         0         0\nShell Face\n         2         2         2         0         0         0         0         0\n*SECTION_SOLID\n         1         1\n*SECTION_SHELL\n         2         2    0.8333         2\n     0.005     0.005     0.005     0.005\n*MAT_PLASTIC_KINEMATIC\n         1    7850.0    2.1+11       0.3     2.5D8     2.1e9       1.0\n       0.0       0.0      0.25\n*MAT_RIGID\n         2    2700.0    7.0e10      0.33\n       1.0         7         7\n*CONTROL_TERMINATION\n    0.0020         0       0.0       0.0       0.0\n*END",
  },
  {
    id: "lustre-example-1",
    title: "Lustre Example 1",
    category: "Lustre",
    lang: "lustre",
    description: "Lustre (.lus) starter model",
    code: "-- Global constants and type aliases\nconst\n  DT: real = 0.01;\n  LIMIT: int = 10;\n\ntype\n  Signal = real;\n\n/* Stateless helper function */\nfunction Clamp(x, lo, hi: real) returns (y: real);\nlet\n  y = if x < lo then lo else if x > hi then hi else x;\ntel\n\n(* Stateful synchronous node *)\nnode Counter(reset: bool) returns (n: int);\nvar\n  next_n: int;\nlet\n  next_n = 0 -> pre(n) + 1;\n  n = if reset then 0 else next_n;\n  assert n >= 0;\ntel",
  },
  {
    id: "lustre-example-2",
    title: "Lustre Example 2",
    category: "Lustre",
    lang: "lustre",
    description: "Lustre (.lus) starter model",
    code: "node ClockedMux(x, y: int; c: bool) returns (z: int; flag: bool);\nvar\n  xs: int when c;\n  ys: int when not c;\n  held: int;\nlet\n  xs = x when c;\n  ys = y when not c;\n  held = current(xs);\n  z = merge c (xs) (ys);\n  flag = (x mod 2 = 0) and (not (y div 2 <> 0) or (c xor false));\ntel",
  },
  {
    id: "magicdraw-example-1",
    title: "MAGICDRAW Example 1",
    category: "MAGICDRAW",
    lang: "magicdraw",
    description: "MAGICDRAW (.mdzip) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n      <xmi:XMI xmi:version="2.5"\n        xmlns:xmi="http://www.omg.org/spec/XMI/20131001"\n        xmlns:uml="http://www.omg.org/spec/UML/20131001"\n        xmlns:uaf="http://www.omg.org/spec/UAF/1.2">\n        <uml:Model xmi:id="m_uaf" name="EnterpriseArch">\n          <packagedElement xmi:type="uml:Class" xmi:id="res_1" name="GroundStation"/>\n        </uml:Model>\n        <uaf:ResourcePerformer xmi:id="st_uaf_1" base_Class="res_1" criticality="DAL-A"/>\n      </xmi:XMI>',
  },
  {
    id: "magicdraw-example-2",
    title: "MAGICDRAW Example 2",
    category: "MAGICDRAW",
    lang: "magicdraw",
    description: "MAGICDRAW (.mdzip) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n      <xmi:XMI xmi:version="2.5" xmlns:xmi="http://www.omg.org/spec/XMI/20131001" xmlns:uml="http://www.omg.org/spec/UML/20131001" xmlns:sysml="http://www.omg.org/spec/SysML/20181001/SysML">\n        <uml:Model xmi:id="m_shared" name="SharedTypes">\n          <packagedElement xmi:type="uml:Class" xmi:id="shared_blk_1" name="SharedSensor"/>\n        </uml:Model>\n        <sysml:Block xmi:id="st_sb1" base_Class="shared_blk_1"/>\n      </xmi:XMI>',
  },
  {
    id: "matpower-example-1",
    title: "MATPOWER Example 1",
    category: "MATPOWER",
    lang: "matpower",
    description: "MATPOWER (.m) starter model",
    code: "function mpc = case_noslack\nmpc.version = '2';\nmpc.baseMVA = 100.0;\nmpc.bus = [\n\t1\t1\t0.0\t0.0\t0.0\t0.0\t1\t1.0\t0.0\t138.0\t1\t1.1\t0.9;\n\t2\t1\t10.0\t5.0\t0.0\t0.0\t1\t1.0\t0.0\t138.0\t1\t1.1\t0.9;\n];\nmpc.gen = [];\nmpc.branch = [\n\t1\t2\t0.01\t0.05\t0.0\t100.0\t0.0\t0.0\t0.0\t0.0\t1\t-360.0\t360.0;\n];",
  },
  {
    id: "matpower-example-2",
    title: "MATPOWER Example 2",
    category: "MATPOWER",
    lang: "matpower",
    description: "MATPOWER (.m) starter model",
    code: "function mpc = case_dup\nmpc.version = '2';\nmpc.baseMVA = 100.0;\nmpc.bus = [\n\t1\t3\t0.0\t0.0\t0.0\t0.0\t1\t1.0\t0.0\t138.0\t1\t1.1\t0.9;\n\t1\t1\t10.0\t5.0\t0.0\t0.0\t1\t1.0\t0.0\t138.0\t1\t1.1\t0.9;\n];\nmpc.gen = [];\nmpc.branch = [];",
  },
  {
    id: "mcnp-example-1",
    title: "MCNP Example 1",
    category: "MCNP",
    lang: "mcnp",
    description: "MCNP (.mcnp) starter model",
    code: "Godiva Bare U-235 Criticality Sphere\nC Block 1: Cell Cards\n1 1 -18.74 -1 IMP:N=1 VOL=2797.5 $ U-235 core\n2 0         1 IMP:N=0            $ Graveyard\n\nC Block 2: Surface Cards\n1 SO 8.741 $ Outer sphere radius (cm)\n\nC Block 3: Data Cards\nMODE N\nM1 92235.80c 0.9473 &\n     92238.80c 0.0527\nMT1 lwtr.01t\nKCODE 2000 1.0 10 50\nKSRC 0.0 0.0 0.0\nF4:N 1\nE4 0.1 1.0 14.0\nPHYS:N 20.0 0.0",
  },
  {
    id: "mcnp-example-2",
    title: "MCNP Example 2",
    category: "MCNP",
    lang: "mcnp",
    description: "MCNP (.mcnp) starter model",
    code: "Multi-Surface Shielding Deck\n1 1 -7.87 -1 2 -3 IMP:N=1 U=1 FILL=2\n2 0 1:-2:3 IMP:N=0\n\n*1 PX 10.0\n2 PX 0.0\n3 RPP -5 5 -5 5 0 10\n4 RCC 0 0 0 0 0 10 3.0\n5 SPH 1 2 3 4.5\n6 C/Z 0 0 2.5\n7 K/Z 0 0 0 0.25\n8 GQ 1 1 1 0 0 0 0 0 0 -9\n\nMODE N P\nM1 26056.80c 1.0\nSDEF POS=0 0 0 VEC=1 0 0 DIR=1 ERG=2.0 PAR=N\nF1:N 1\nF2:N 1\nF5:N 15 0 0 0.5\nF6:N 1\nF8:P 1\nNPS 5000",
  },
  {
    id: "melcor-example-1",
    title: "MELCOR Example 1",
    category: "MELCOR",
    lang: "melcor",
    description: "MELCOR (.mel) starter model",
    code: "! Sandia MELCOR 2.x PWR Severe Accident Deck\nMELGEN_INPUT\nTITLE 'PWR Station Blackout Benchmark'\n\nEXEC_INPUT\n  EXEC_TSTART 0.0\n  EXEC_TEND 100.0\n  EXEC_DT 0.05 1.0 1.0e-5\n\nCVH_INPUT\n  CV_ID 'RCS_Vessel' 100 NORMAL\n  CV_THR 1.55e7 580.0 0.4 0.6\n  CV_PAS 85.0 0.0 12.0\n  CV_NCG 'N2' 0.02\n\n  CV_ID 'Containment' 200 NORMAL\n  CV_THR 1.01325e5 310.0 0.0 0.1\n  CV_PAS 50000.0 0.0 40.0\n\nFL_INPUT\n  FL_ID 'LOCA_Break' 10\n  FL_FT 100 200 4.0 4.0\n  FL_GEO 0.08 1.5 1.0\n  FL_USL 1.8 2.2\n  FL_IC 0.0\n\nHS_INPUT\n  HS_ID 'Vessel_Wall' 1001 CYLINDRICAL\n  HS_GD 0.2 120.0 190320.0 21.5 530.0 7930.0\n  HS_LB 100 1500.0\n  HS_RB 200 50.0\n  HS_TEMP 570.0\n  HS_SRC 0.0\n\nCOR_INPUT\n  COR_RP 5 10 3.0e9\n  COR_ZDF 95000.0 340.0 600.0 4800.0 22000.0 100\n  COR_PWR 3.2e7 3.0e9\n  COR_OX ON URBANIC_HEIDRICK 4800.0 22000.0\n\nRN1_INPUT\n  RN1_CLS 1 'XE' 150.0 0.05\n  RN1_CLS 2 'CS' 120.0 0.02\n\nCF_INPUT\n  CF_ID 'Vessel_DP' 1 SUBTRACT\n  CF_SAI 1.0 0.0 0.0\n  CF_ARG CVH 100 P 1.0\n  CF_ARG CVH 200 P -1.0\n\nTF_INPUT\n  TF_ID 'Decay_Curve' 10 1.0 0.0\n  TF_TAB 0.0 1.0 100.0 0.5 1000.0 0.2\n\nMP_INPUT\n  MP_ID 'Fuel_Cp' 1 UO2 CP 310.0\n\nNCG_INPUT\n  NCG_ID 'H2' 1 2.01588 14307.0\n\nEND",
  },
  {
    id: "melcor-example-2",
    title: "MELCOR Example 2",
    category: "MELCOR",
    lang: "melcor",
    description: "MELCOR (.mel) starter model",
    code: "MELGEN_INPUT ! start melgen\nTITLE 'Combined Run'\nMELCOR_INPUT ! start melcor\nEXEC_INPUT\n  EXEC_TEND 50.0 ! 50 second transient\nEND",
  },
  {
    id: "mlxtran-example-1",
    title: "MLXTRAN Example 1",
    category: "MLXTRAN",
    lang: "mlxtran",
    description: "MLXTRAN (.mlxtran) starter model",
    code: "; High-throughput two-compartment oral MLXTRAN benchmark\n[LONGITUDINAL]\ninput = {ka, V, Cl, Q, V2}\n\nEQUATION:\nddt_Ad = -ka * Ad\nddt_Ac = ka * Ad - (Cl / V) * Ac - (Q / V) * Ac + (Q / V2) * Ap\nddt_Ap = (Q / V) * Ac - (Q / V2) * Ap\nCc = Ac / V\n\nOUTPUT:\noutput = {Cc}",
  },
  {
    id: "mlxtran-example-2",
    title: "MLXTRAN Example 2",
    category: "MLXTRAN",
    lang: "mlxtran",
    description: "MLXTRAN (.mlxtran) starter model",
    code: "[LONGITUDINAL]\ninput = {ka, V, Cl, Q, V2}\n\nEQUATION:\nddt_Ad = -ka * Ad\nddt_Ac = ka * Ad - (Cl / V) * Ac - (Q / V) * Ac + (Q / V2) * Ap\nddt_Ap = (Q / V) * Ac - (Q / V2) * Ap\nCc = Ac / V\n\nOUTPUT:\noutput = {Cc}",
  },
  {
    id: "modelscript-example-1",
    title: "MODELSCRIPT Example 1",
    category: "MODELSCRIPT",
    lang: "modelscript",
    description: "MODELSCRIPT (.modelscript) starter model",
    code: "function fibonacci(n: i32): i32 {\n  if (n <= 1) return n;\n  let a = 0;\n  let b = 1;\n  let i = 2;\n  while (i <= n) {\n    let next = a + b;\n    a = b;\n    b = next;\n    i = i + 1;\n  }\n  return b;\n}\n\nreturn fibonacci(10);",
  },
  {
    id: "modelscript-example-2",
    title: "MODELSCRIPT Example 2",
    category: "MODELSCRIPT",
    lang: "modelscript",
    description: "MODELSCRIPT (.modelscript) starter model",
    code: "let selected = \n  for c in components\n  let p := c.pressure\n  where p > 150\n  order by p descending\n  return { name: c.name, pressure: p };\n\nreturn selected;",
  },
  {
    id: "modflow-example-1",
    title: "MODFLOW Example 1",
    category: "MODFLOW",
    lang: "modflow",
    description: "MODFLOW (.dis) starter model",
    code: "# MODFLOW 6 Simulation Model\nBEGIN DIS6\n  NLAY 2\n  NROW 3\n  NCOL 3\n  DELR 100.0\n  DELC 100.0\n  TOP 50.0\n  BOTM 20.0 0.0\nEND DIS6\n\nBEGIN NPF6\n  K 15.0\n  K33 2.0\n  SS 1.0e-5\n  SY 0.18\nEND NPF6\n\nBEGIN WEL6\n  1 2 2 -400.0\nEND WEL6\n\nBEGIN RIV6\n  1 1 2 48.0 200.0 45.0\nEND RIV6\n\nBEGIN CHD6\n  1 1 1 50.0\n  1 3 3 42.0\nEND CHD6",
  },
  {
    id: "modflow-example-2",
    title: "MODFLOW Example 2",
    category: "MODFLOW",
    lang: "modflow",
    description: "MODFLOW (.dis) starter model",
    code: "BEGIN DIS6\n  NLAY 2\n  NROW 3\n  NCOL 3\n  DELR 100.0\n  DELC 100.0\n  TOP 50.0\n  BOTM 20.0 0.0\nEND DIS6\nBEGIN NPF6\n  K 15.0\nEND NPF6",
  },
  {
    id: "molfile-example-1",
    title: "Benzene (C6H6) V2000 Molfile",
    category: "MDL Molfile",
    lang: "molfile",
    description: "MDL Molfile (.mol) starter model",
    code: "Benzene\n  ModelScript\n\n  6  6  0  0  0  0  0  0  0  0999 V2000\n    1.2124    0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    1.2124   -0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    0.0000   -1.4000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n   -1.2124   -0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n   -1.2124    0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    0.0000    1.4000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n  1  2  2  0  0  0  0\n  2  3  1  0  0  0  0\n  3  4  2  0  0  0  0\n  4  5  1  0  0  0  0\n  5  6  2  0  0  0  0\n  6  1  1  0  0  0  0\nM  END",
  },
  {
    id: "molfile-example-2",
    title: "Ethanol (C2H5OH) V2000 Molfile",
    category: "MDL Molfile",
    lang: "molfile",
    description: "MDL Molfile (.mol) starter model",
    code: "Ethanol\n  ModelScript\n\n  3  2  0  0  0  0  0  0  0  0999 V2000\n   -0.0141    1.0315    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n   -0.0141   -0.4685    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    1.2849   -1.2185    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0\n  1  2  1  0  0  0  0\n  2  3  1  0  0  0  0\nM  END",
  },
  {
    id: "mps-example-1",
    title: "IBM MPS Example 1",
    category: "IBM MPS",
    lang: "mps",
    description: "IBM MPS (.mps) starter model",
    code: "* Free-format MPS with all bound types\nNAME          ALLBOUNDS\nOBJSENSE\n  MAX\nROWS\n N  OBJ\n L  R1\n G  R2\n E  R3\nCOLUMNS\n    X_FREE    OBJ       2.5          R1        1.0\n    X_FIXED   OBJ       1.0          R1        1.0\n    X_MI      OBJ       -0.5         R2        1.0\n    X_PL      OBJ       3.0          R3        1.0\n    MARK0001  'MARKER'               'INTORG'\n    Y_BIN     OBJ       5.0          R1        2.0\n    Y_INT     OBJ       4.0          R2        1.5\n    MARK0002  'MARKER'               'INTEND'\nRHS\n    RHS1      R1        20.0         R2        5.0\n    RHS1      R3        10.0\nRANGES\n    RNG1      R1        6.0          R3        2.0\nBOUNDS\n FR BND1      X_FREE\n FX BND1      X_FIXED   3.5\n MI BND1      X_MI\n PL BND1      X_PL\n BV BND1      Y_BIN\n LI BND1      Y_INT     1\n UI BND1      Y_INT     8\nENDATA",
  },
  {
    id: "mps-example-2",
    title: "IBM MPS Example 2",
    category: "IBM MPS",
    lang: "mps",
    description: "IBM MPS (.mps) starter model",
    code: "NAME          QP_DEMO\nROWS\n N  OBJ\n G  C1\nCOLUMNS\n    X1        OBJ       -2           C1        1\n    X2        OBJ       -6           C1        1\nRHS\n    RHS1      C1        2\nQUADOBJ\n    X1        X1        2\n    X1        X2        -1\n    X2        X2        4\nENDATA",
  },
  {
    id: "nasa-cdf-example-1",
    title: "NASA CDF Example 1",
    category: "NASA CDF",
    lang: "nasa-cdf",
    description: "NASA CDF (.skt) starter model",
    code: '! THEMIS-A Fluxgate Magnetometer L2 Skeleton Table\n#header\n  CDF NAME: tha_l2_fgm_20250315.cdf\n  DATA ENCODING: NETWORK\n  MAJORITY: ROW_MAJOR\n  FORMAT: SINGLE\n  VERSION: 3.8.0\n\n#GLOBALattributes\n  "Project" 0: CDF_CHAR { "THEMIS" }\n  "Source_name" 0: CDF_CHAR { "THA>Themis Probe A" }\n  "Discipline" 0: CDF_CHAR { "Space Physics>Magnetospheric Science" }\n  "Data_type" 0: CDF_CHAR { "L2>Level 2 Science Data" }\n  "Descriptor" 0: CDF_CHAR { "FGM>Fluxgate Magnetometer" }\n\n#VARIABLEattributes\n  "DEPEND_0"\n  "UNITS"\n  "VALIDMIN"\n  "VALIDMAX"\n  "FILLVAL"\n  "VAR_TYPE"\n\n#variables\n  "EPOCH" CDF_EPOCH 1 0:[] T\n    "VAR_TYPE" CDF_CHAR { "support_data" }\n    "UNITS" CDF_CHAR { "ms" }\n    [0] = "2025-03-15T12:00:00.000Z"\n    [1] = "2025-03-15T12:00:01.000Z"\n    [2] = "2025-03-15T12:00:02.000Z"\n  .\n  "B_GSE" CDF_REAL4 1 1:[3] T T\n    "DEPEND_0" CDF_CHAR { "EPOCH" }\n    "UNITS" CDF_CHAR { "nT" }\n    "VALIDMIN" CDF_REAL4 { -65536.0, -65536.0, -65536.0 }\n    "VALIDMAX" CDF_REAL4 { 65536.0, 65536.0, 65536.0 }\n    "FILLVAL" CDF_REAL4 { -1.0e31 }\n    "VAR_TYPE" CDF_CHAR { "data" }\n    [0] = { 3.0, 4.0, 0.0 }\n    [1] = { 6.0, 8.0, 0.0 }\n    [2] = { 0.0, 0.0, 5.0 }\n  .\n#end',
  },
  {
    id: "nasa-cdf-example-2",
    title: "NASA CDF Example 2",
    category: "NASA CDF",
    lang: "nasa-cdf",
    description: "NASA CDF (.skt) starter model",
    code: '#header\n  CDF NAME: psp_fld_mag.cdf\n  DATA ENCODING: NETWORK\n  MAJORITY: ROW_MAJOR\n  FORMAT: SINGLE\n  VERSION: 3.8.0\n\n#GLOBALattributes\n  "Project" 0: CDF_CHAR { "Parker Solar Probe" }\n  "Descriptor" 0: CDF_CHAR { "FIELDS_MAG" }\n\n#VARIABLEattributes\n  "DEPEND_0"\n  "UNITS"\n\n#variables\n  "EPOCH" CDF_EPOCH 1 0:[] T\n    "UNITS" CDF_CHAR { "ms" }\n    [0] = 63113947200000\n    [1] = 63113947201000\n    [2] = 63113947202000\n  .\n  "B_RTN" CDF_REAL8 1 1:[3] T T\n    "DEPEND_0" CDF_CHAR { "EPOCH" }\n    "UNITS" CDF_CHAR { "nT" }\n    [0] = { 12.345678901, -4.567890123, 0.987654321 }\n    [1] = { 13.111111111, -5.222222222, 1.333333333 }\n    [2] = { 14.000000000, -6.500000000, 2.250000000 }\n  .\n  "QUALITY_FLAG" CDF_INT4 1 0:[] T\n    "DEPEND_0" CDF_CHAR { "EPOCH" }\n    "UNITS" CDF_CHAR { "flag" }\n    [0] = 0\n    [1] = 0\n    [2] = 1\n  .\n#end',
  },
  {
    id: "nec2-example-1",
    title: "NEC-2 Example 1",
    category: "NEC-2",
    lang: "nec2",
    description: "NEC-2 (.nec) starter model",
    code: "CM Half-Wave Dipole at 300 MHz\nCE\nGW 1 21 0 0 -0.25 0 0 0.25 0.001\nGE 0\nFR 0 1 0 0 300.0 0\nEX 0 1 11 0 1.0 0.0\nRP 0 37 1 1000 0 0 5 0\nEN",
  },
  {
    id: "nec2-example-2",
    title: "NEC-2 Example 2",
    category: "NEC-2",
    lang: "nec2",
    description: "NEC-2 (.nec) starter model",
    code: "CM Parametric Dipole\nCE\nSY freq=146.0\nSY lambda=299.792458/freq\nSY halfLen=0.25*lambda, rad=0.001\nGW 1, 21, 0, 0, -halfLen, 0, 0, halfLen, rad\nGE 0\nFR 0, 3, 0, 0, freq-2, 2.0\nEX 0, 1, 11, 0, 1, 0\nXQ\nEN",
  },
  {
    id: "netcdf-example-1",
    title: "NetCDF Example 1",
    category: "NetCDF",
    lang: "netcdf",
    description: "NetCDF (.cdl) starter model",
    code: '// Unidata NetCDF Classic CF-1.8 Atmospheric Grid Example\nnetcdf atmos_grid {\ndimensions:\n  time = UNLIMITED ; // (2 currently)\n  lat = 2 ;\n  lon = 3 ;\nvariables:\n  double time(time) ;\n    time:units = "hours since 2026-01-01 00:00:00" ;\n    time:long_name = "forecast time" ;\n  float lat(lat) ;\n    lat:units = "degrees_north" ;\n    lat:long_name = "latitude" ;\n  float lon(lon) ;\n    lon:units = "degrees_east" ;\n    lon:long_name = "longitude" ;\n  float temperature(time, lat, lon) ;\n    temperature:units = "K" ;\n    temperature:long_name = "Air Temperature" ;\n    temperature:standard_name = "air_temperature" ;\n    temperature:_FillValue = -9999.f ;\n  short flag(lat) ;\n    flag:units = "1" ;\n    flag:long_name = "quality flag" ;\n  byte mask(lon) ;\n    mask:units = "1" ;\n    mask:long_name = "land sea mask" ;\n  int station_id ;\n    station_id:units = "1" ;\n    station_id:long_name = "WMO station identifier" ;\n  char station_name(lon) ;\n\n// global attributes:\n  :Conventions = "CF-1.8" ;\n  :title = "Atmospheric Forecast Slice" ;\n  :version = 1, 2 ;\ndata:\n  time = 0, 6 ;\n  lat = -10.0, 10.0 ;\n  lon = 0.0, 15.0, 30.0 ;\n  temperature =\n    280.5, 281.0, 282.5,\n    285.0, _, 287.0,\n    281.5, 282.0, 283.5,\n    286.0, 287.0, 288.0 ;\n  flag = 1s, 2s ;\n  mask = 0b, 1b, 1b ;\n  station_id = 72469 ;\n  station_name = "DEN" ;\n}',
  },
  {
    id: "netcdf-example-2",
    title: "NetCDF Example 2",
    category: "NetCDF",
    lang: "netcdf",
    description: "NetCDF (.cdl) starter model",
    code: 'netcdf weather_grid {\ndimensions:\n  lat = 180 ;\n  lon = 360 ;\n  time = UNLIMITED ;\nvariables:\n  float temp(time, lat, lon) ;\n    temp:units = "kelvin" ;\n    temp:long_name = "Air Temperature" ;\n}',
  },
  {
    id: "nifti-example-1",
    title: "NIFTI Example 1",
    category: "NIFTI",
    lang: "nifti",
    description: "NIFTI (.nii.json) starter model",
    code: '{\n  "nifti_version": 1,\n  "magic": "n+1",\n  "descrip": "MNI152 T1w 1mm Isotropic Structural Brain Volume",\n  "dim": [3, 182, 218, 182, 1, 1, 1, 1],\n  "pixdim": [1.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0],\n  "datatype": "INT16",\n  "qform_code": 4,\n  "sform_code": 4,\n  "srow_x": [-1.0, 0.0, 0.0, 90.0],\n  "srow_y": [0.0, 1.0, 0.0, -126.0],\n  "srow_z": [0.0, 0.0, 1.0, -72.0]\n}',
  },
  {
    id: "nifti-example-2",
    title: "NIFTI Example 2",
    category: "NIFTI",
    lang: "nifti",
    description: "NIFTI (.nii.json) starter model",
    code: "NRRD0004\ntype: int16\ndimension: 3\nsizes: 2 2 2\nspace directions: (1.5,0,0) (0,1.5,0) (0,0,2.0)\nspace origin: (-10.0, -20.0, 5.0)\nSegment0_Name:=Hippocampus\nSegment0_LabelValue:=1\n\n1 1 0 0\n1 0 0 1",
  },
  {
    id: "nmea0183-example-1",
    title: "NMEA 0183 Example 1",
    category: "NMEA 0183",
    lang: "nmea0183",
    description: "NMEA 0183 (.nmea) starter model",
    code: "$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47\n$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A",
  },
  {
    id: "nmea0183-example-2",
    title: "NMEA 0183 Example 2",
    category: "NMEA 0183",
    lang: "nmea0183",
    description: "NMEA 0183 (.nmea) starter model",
    code: "$GPGLL,4916.45,N,12311.12,W,225444,A,*1D\n$GPVTG,054.7,T,034.4,M,005.5,N,010.2,K*48",
  },
  {
    id: "nmodl-example-1",
    title: "NMODL Example 1",
    category: "NMODL",
    lang: "nmodl",
    description: "NMODL (.mod) starter model",
    code: "TITLE High-Throughput Hodgkin-Huxley Benchmark\n\nNEURON {\n  SUFFIX hh_bench\n  USEION na READ ena WRITE ina\n  USEION k READ ek WRITE ik\n}\n\nPARAMETER {\n  gnabar = 120.0\n  gkbar = 36.0\n  ena = 50.0\n  ek = -77.0\n}\n\nSTATE {\n  m\n  h\n  n\n}\n\nBREAKPOINT {\n  SOLVE states METHOD cnexp\n  ina = gnabar*m*m*m*h*(v - ena)\n  ik = gkbar*n*n*n*n*(v - ek)\n}\n\nDERIVATIVE states {\n  m' = (0.5 - m)/1.0\n  h' = (0.5 - h)/1.0\n  n' = (0.5 - n)/1.0\n}",
  },
  {
    id: "nmodl-example-2",
    title: "NMODL Example 2",
    category: "NMODL",
    lang: "nmodl",
    description: "NMODL (.mod) starter model",
    code: "TITLE Delayed Rectifier Potassium Channel (K_V)\n\nNEURON {\n  SUFFIX k_hh\n  USEION k READ ek WRITE ik\n  RANGE gkbar, gk, ik\n  GLOBAL ninf, ntau\n}\n\nPARAMETER {\n  gkbar = 36.0 (mS/cm2) <0, 1e9>\n  ek = -77.0 (mV)\n}\n\nSTATE {\n  n\n}\n\nASSIGNED {\n  v (mV)\n  ik (mA/cm2)\n  gk (mS/cm2)\n}\n\nBREAKPOINT {\n  SOLVE states METHOD cnexp\n  gk = gkbar * (n^4)\n  ik = gk * (v - ek)\n}\n\nDERIVATIVE states {\n  n' = (ninf - n) / ntau\n}",
  },
  {
    id: "nmtran-example-1",
    title: "NMTRAN Example 1",
    category: "NMTRAN",
    lang: "nmtran",
    description: "NMTRAN (.ctl) starter model",
    code: "$PROBLEM MINIMAL ADVAN2 SCHEMA DEFAULTS\n$SUBROUTINES ADVAN2 TRANS2\n$PK\n  F1 = 1",
  },
  {
    id: "nmtran-example-2",
    title: "NMTRAN Example 2",
    category: "NMTRAN",
    lang: "nmtran",
    description: "NMTRAN (.ctl) starter model",
    code: "$PROBLEM Warfarin Population Pharmacokinetics\n$DATA warfarin.csv IGNORE=@\n$INPUT ID TIME DV AMT RATE\n$SUBROUTINES ADVAN2 TRANS2\n$PK\n  CL = THETA(1) * EXP(ETA(1))\n  V = THETA(2) * EXP(ETA(2))\n  KA = THETA(3)\n  S2 = V\n$ERROR\n  Y = F + F * EPS(1)\n$THETA\n  (0.01, 1.5, 50.0)\n  (0.1, 10.0, 100.0)\n  (0.01, 0.5, 5.0)\n$OMEGA\n  0.09\n  0.04\n$SIGMA\n  0.04\n$ESTIMATION METHOD=1 INTER MAXEVAL=9999",
  },
  {
    id: "obj-example-1",
    title: "Wavefront OBJ Example 1",
    category: "Wavefront OBJ",
    lang: "obj",
    description: "Wavefront OBJ (.obj) starter model",
    code: "# Unit Cube\nv 0.0 0.0 0.0\nv 1.0 0.0 0.0\nv 1.0 1.0 0.0\nv 0.0 1.0 0.0\nv 0.0 0.0 1.0\nv 1.0 0.0 1.0\nv 1.0 1.0 1.0\nv 0.0 1.0 1.0\nf 1 2 3 4\nf 5 6 7 8\nf 1 2 6 5",
  },
  {
    id: "obj-example-2",
    title: "Wavefront OBJ Example 2",
    category: "Wavefront OBJ",
    lang: "obj",
    description: "Wavefront OBJ (.obj) starter model",
    code: "# Pyramid\nv -1.0 0.0 -1.0\nv 1.0 0.0 -1.0\nv 1.0 0.0 1.0\nv -1.0 0.0 1.0\nv 0.0 1.5 0.0\nf 1 2 3 4\nf 1 2 5\nf 2 3 5\nf 3 4 5\nf 4 1 5",
  },
  {
    id: "ocpp-example-1",
    title: "OCPP Example 1",
    category: "OCPP",
    lang: "ocpp",
    description: "OCPP (.ocpp) starter model",
    code: 'station "Fleet_Depot_1" {\n  model: "Terra-184"\n  vendor: "ABB"\n  gridLimitKW: 180.0\n\n  evse 1 {\n    connector 1 {\n      type: "CCS2"\n      maxPowerKW: 90.0\n      currentSession: {\n        transactionId: "TX-1001"\n        evBatteryCapacityKWh: 80.0\n        currentSoC: 0.2\n        targetSoC: 0.8\n        departureMinutes: 45\n      }\n    }\n  }\n\n  evse 2 {\n    connector 1 {\n      type: "CCS2"\n      maxPowerKW: 90.0\n      currentSession: {\n        transactionId: "TX-1002"\n        evBatteryCapacityKWh: 120.0\n        currentSoC: 0.4\n        targetSoC: 0.9\n        departureMinutes: 60\n      }\n    }\n  }\n}',
  },
  {
    id: "ocpp-example-2",
    title: "OCPP Example 2",
    category: "OCPP",
    lang: "ocpp",
    description: "OCPP (.ocpp) starter model",
    code: 'station "DCFC_Depot" {\n  gridLimitKW: 200.0\n\n  evse 1 {\n    connector 1 {\n      maxPowerKW: 100.0\n      currentSession: {\n        transactionId: "TX-1"\n        evBatteryCapacityKWh: 80.0\n        currentSoC: 0.25\n        targetSoC: 0.85\n        departureMinutes: 45\n      }\n    }\n  }\n\n  evse 2 {\n    connector 1 {\n      maxPowerKW: 100.0\n      currentSession: {\n        transactionId: "TX-2"\n        evBatteryCapacityKWh: 60.0\n        currentSoC: 0.50\n        targetSoC: 0.90\n        departureMinutes: 60\n      }\n    }\n  }\n}',
  },
  {
    id: "olga-example-1",
    title: "OLGA Example 1",
    category: "OLGA",
    lang: "olga",
    description: "OLGA (.opi) starter model",
    code: '<?xml version="1.0" encoding="utf-8"?>\n<Model Name="Subsea Tieback Riser System" StartTime="0" EndTime="3600" MinDt="0.1" MaxDt="1.0">\n  <Flowpath Name="FLOWLINE_01">\n    <Pipe Name="SEABED_LINE" Length="3500.0" Diameter="0.254" Elevation="-80.0" Roughness="0.000045" Discretization="12" />\n    <Pipe Name="CATENARY_RISER" Length="950.0" Diameter="0.254" Elevation="180.0" Roughness="0.000045" Discretization="8" />\n    <Valve Name="TOPSIDE_CHOKE" Position="4450.0" Diameter="0.15" Opening="0.80" Cd="0.84" />\n    <Source Name="WELL_MANIFOLD" Position="0.0" TotalMassRate="34.0" GasMassFraction="0.22" WaterCut="0.06" Pressure="15000000" Temperature="340.15" />\n  </Flowpath>\n  <Node Name="WELLHEAD" Type="MASS_SOURCE" Flowpath="FLOWLINE_01" Fraction="0.0" Pressure="15000000" Temperature="340.15" MassRate="34.0" />\n  <Node Name="PLATFORM" Type="SEPARATOR" Flowpath="FLOWLINE_01" Fraction="1.0" Pressure="3000000" Temperature="293.15" />\n</Model>',
  },
  {
    id: "olga-example-2",
    title: "OLGA Example 2",
    category: "OLGA",
    lang: "olga",
    description: "OLGA (.opi) starter model",
    code: '<?xml version="1.0" encoding="utf-8"?>\n<Model Name="North Sea 12in Tieback" StartTime="0" EndTime="120" MinDt="0.1" MaxDt="1.0">\n  <Flowpath Name="FLOWLINE_01">\n    <Pipe Name="SUBSEA_PIPE" Length="4200.0" Diameter="0.3048" Elevation="-150.0" Roughness="0.000045" Discretization="12" />\n    <Pipe Name="RISER" Length="850.0" Diameter="0.3048" Elevation="165.0" Roughness="0.000045" Discretization="8" />\n    <Valve Name="CHOKE" Position="5050.0" Diameter="0.18" Opening="0.80" Cd="0.84" />\n  </Flowpath>\n  <Node Name="WELLHEAD" Type="TERMINAL" Flowpath="FLOWLINE_01" Fraction="0.0" Pressure="14000000" Temperature="340.15" MassRate="38.0" />\n  <Node Name="PLATFORM" Type="SEPARATOR" Flowpath="FLOWLINE_01" Fraction="1.0" Pressure="3500000" Temperature="295.15" />\n</Model>',
  },
  {
    id: "oneliner-example-1",
    title: "ONELINER Example 1",
    category: "ONELINER",
    lang: "oneliner",
    description: "ONELINER (.olx) starter model",
    code: '[CASE DATA]\nBASE_MVA=100.0, FREQ=60.0, TITLE="230kV Regional Interconnection"\n\n[BUS DATA]\n// BUS_ID, BUS_NAME, BASE_KV, AREA, ZONE\n101, "SUB_NORTH", 230.0, 1, 1\n102, "SUB_SOUTH", 230.0, 1, 1\n103, "GEN_PLANT", 13.8, 1, 1\n\n[LINE DATA]\n// LINE_ID, BUS1, BUS2, CKT, R1, X1, R0, X0, B1, B0, RATING, LENGTH\n"LN101-102", 101, 102, "1", 0.008, 0.065, 0.024, 0.195, 0.05, 0.03, 400.0, 32.5\n"XF102-103", 102, 103, "T1", 0.001, 0.080, 0.001, 0.080, 0.00, 0.00, 500.0, 0.0\n\n[MUTUAL DATA]\n// LINE1, LINE2, R0M, X0M\n"LN101-102", "LN101-102B", 0.012, 0.098\n\n[GENERATOR DATA]\n// GEN_ID, BUS_ID, MVA, R1_SUB, X1_SUB, R0, X0\n"G1", 103, 450.0, 0.002, 0.145, 0.001, 0.065\n\n[RELAY OVERCURRENT]\n// RELAY_ID, NAME, BRANCH, BUS, PICKUP, CT_RATIO, TD, CURVE, INST\n"OC1", "SEL_51_NORTH", "LN101-102", 101, 800.0, 240.0, 3.0, "IEEE_Very_Inverse", 4800.0\n\n[RELAY DISTANCE]\n// RELAY_ID, NAME, BRANCH, BUS, Z1_REACH, Z2_REACH, Z2_DELAY, Z3_REACH, Z3_DELAY\n"DIST1", "SEL_21_NORTH", "LN101-102", 101, 5.2, 7.8, 0.35, 12.0, 1.0',
  },
  {
    id: "oneliner-example-2",
    title: "ONELINER Example 2",
    category: "ONELINER",
    lang: "oneliner",
    description: "ONELINER (.olx) starter model",
    code: '[CASE DATA]\nBASE_MVA=100.0, FREQ=60.0, TITLE="Plugin Test Substation"\n\n[BUS DATA]\n101, "BUS_A", 138.0, 1, 1\n102, "BUS_B", 138.0, 1, 1\n\n[LINE DATA]\n"L101-102", 101, 102, "1", 0.01, 0.1, 0.03, 0.3, 0.01, 0.005, 200.0, 10.0\n\n[GENERATOR DATA]\n"G101", 101, 200.0, 0.005, 0.15, 0.002, 0.08\n\n[RELAY OVERCURRENT]\n"OC1", "SEL_51", "L101-102", 101, 600.0, 120.0, 2.0, "IEEE_Very_Inverse"',
  },
  {
    id: "openadr-example-1",
    title: "OPENADR Example 1",
    category: "OPENADR",
    lang: "openadr",
    description: "OPENADR (.oadr) starter model",
    code: 'program "Summer_Peak_Flex" {\n  event "DR_EV_01" {\n    status: "active"\n    signalType: "setpoint"\n    targetVenId: "VEN-FLEET-DEPOT-1"\n\n    interval {\n      start: "2026-07-15T14:00:00Z"\n      durationSeconds: 7200\n      payload: 100.0\n    }\n\n    interval {\n      start: "2026-07-15T16:00:00Z"\n      durationSeconds: 3600\n      payload: 50.0\n    }\n  }\n}',
  },
  {
    id: "openadr-example-2",
    title: "OPENADR Example 2",
    category: "OPENADR",
    lang: "openadr",
    description: "OPENADR (.oadr) starter model",
    code: '<oadrPayload xmlns="http://openadr.org/oadr-2.0b/2012/07">\n  <oadrDistributeEvent>\n    <oadrEvent>\n      <eiEvent>\n        <eventDescriptor>\n          <eventID>EVENT-PEAK-SHAVE-99</eventID>\n          <eventStatus>active</eventStatus>\n        </eventDescriptor>\n        <eiTarget>\n          <venID>VEN-CHILLER-PLANT-4</venID>\n        </eiTarget>\n        <eiEventSignals>\n          <eiEventSignal>\n            <signalType>setpoint</signalType>\n            <intervals>\n              <interval>\n                <dtstart><date-time>2026-08-01T15:00:00Z</date-time></dtstart>\n                <duration><duration>PT3600S</duration></duration>\n                <signalPayload><payloadFloat>75.0</payloadFloat></signalPayload>\n              </interval>\n            </intervals>\n          </eiEventSignal>\n        </eiEventSignals>\n      </eiEvent>\n    </oadrEvent>\n  </oadrDistributeEvent>\n</oadrPayload>',
  },
  {
    id: "opendrive-example-1",
    title: "OPENDRIVE Example 1",
    category: "OPENDRIVE",
    lang: "opendrive",
    description: "OPENDRIVE (.xodr) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<OpenDRIVE>\n  <header revMajor="1" revMinor="6" name="Highway_Section"/>\n  <road id="101" length="250.0" junction="-1">\n    <planView>\n      <geometry s="0" x="10" y="20" hdg="0.5" length="250">\n        <line/>\n      </geometry>\n    </planView>\n    <elevationProfile>\n      <elevation s="0" a="100.0" b="0.03" c="0" d="0"/>\n    </elevationProfile>\n    <lateralProfile>\n      <superelevation s="0" a="0.04" b="0" c="0" d="0"/>\n    </lateralProfile>\n    <lanes>\n      <laneSection s="0">\n        <center><lane id="0" type="none"/></center>\n        <right><lane id="-1" type="driving"><width sOffset="0" a="3.5" b="0" c="0" d="0"/></lane></right>\n      </laneSection>\n    </lanes>\n  </road>\n</OpenDRIVE>',
  },
  {
    id: "opendrive-example-2",
    title: "OPENDRIVE Example 2",
    category: "OPENDRIVE",
    lang: "opendrive",
    description: "OPENDRIVE (.xodr) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n    <OpenDRIVE>\n      <header revMajor="1" revMinor="6"/>\n      <road id="1" length="100.0" junction="-1">\n        <planView><geometry s="0" x="0" y="0" hdg="0" length="100"><line/></geometry></planView>\n        <lanes><laneSection s="0"><center><lane id="0" type="none"/></center></laneSection></lanes>\n      </road>\n      <road id="2" length="100.0" junction="-1">\n        <planView><geometry s="0" x="100" y="0" hdg="0" length="100"><line/></geometry></planView>\n        <lanes><laneSection s="0"><center><lane id="0" type="none"/></center></laneSection></lanes>\n      </road>\n    </OpenDRIVE>',
  },
  {
    id: "opendss-example-1",
    title: "OPENDSS Example 1",
    category: "OPENDSS",
    lang: "opendss",
    description: "OPENDSS (.dss) starter model",
    code: "! 4-Bus Feeder with High Penetration Rooftop Solar\nClear\nNew Circuit.HighPvGrid basekv=115.0 pu=1.02 phases=3 bus1=SourceBus\n\nNew LineCode.100 nphases=3 r1=0.25 x1=0.45 units=km\n\nNew Transformer.SubXfmr phases=3 windings=2 buses=[SourceBus, SubBus] kvs=[115, 12.47] kvas=[10000, 10000] %loadloss=0.5 xhl=5.0\n\nNew Line.Line1 bus1=SubBus bus2=FeederEnd phases=3 linecode=100 length=4.0\n\n! Light load during noon\nNew Load.LightLoad bus1=FeederEnd phases=3 kv=12.47 kw=200 kvar=50\n\n! Heavy solar generation causing reverse power flow and overvoltage\nNew PVSystem.RoofSolar bus1=FeederEnd phases=3 kv=12.47 kva=2500 pmpp=2200\n\nSet VoltageBases = [115, 12.47]\nCalcVoltageBases\nSolve",
  },
  {
    id: "opendss-example-2",
    title: "OPENDSS Example 2",
    category: "OPENDSS",
    lang: "opendss",
    description: "OPENDSS (.dss) starter model",
    code: "! Feeder with Heavy Inductive Load for Loss Minimization\nClear\nNew Circuit.LossyGrid basekv=115.0 pu=1.0 phases=3 bus1=SourceBus\n\nNew LineCode.100 nphases=3 r1=0.2 x1=0.3 units=km\n\nNew Transformer.SubXfmr phases=3 windings=2 buses=[SourceBus, SubBus] kvs=[115, 12.47] kvas=[10000, 10000]\n\nNew Line.Line1 bus1=SubBus bus2=MidBus phases=3 linecode=100 length=2.0\nNew Line.Line2 bus1=MidBus bus2=EndBus phases=3 linecode=100 length=3.0\n\nNew Load.HeavyInductive bus1=EndBus phases=3 kv=12.47 kw=1500 kvar=1000\n\n! Smart Inverter solar available for reactive power support\nNew PVSystem.SmartInverter bus1=EndBus phases=3 kv=12.47 kva=2000 pmpp=1000\n\nSet VoltageBases = [115, 12.47]\nCalcVoltageBases\nSolve",
  },
  {
    id: "openscenario-example-1",
    title: "OPENSCENARIO Example 1",
    category: "OPENSCENARIO",
    lang: "openscenario",
    description: "OPENSCENARIO (.xosc) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<OpenSCENARIO>\n  <FileHeader revMajor="1" revMinor="2" date="2026-10-26T12:00:00" description="DAE Lowering Test" author="ModelScript"/>\n  <Entities>\n    <ScenarioObject name="Ego">\n      <Vehicle name="Ego" vehicleCategory="car"/>\n    </ScenarioObject>\n    <ScenarioObject name="Npc1">\n      <Vehicle name="Npc1" vehicleCategory="car"/>\n    </ScenarioObject>\n  </Entities>\n  <Storyboard>\n    <Init>\n      <Actions>\n        <Private entityRef="Ego">\n          <PrivateAction>\n            <TeleportAction><Position><WorldPosition x="0.0" y="0.0" z="0.0"/></Position></TeleportAction>\n          </PrivateAction>\n          <PrivateAction>\n            <LongitudinalAction>\n              <SpeedAction>\n                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>\n                <SpeedActionTarget><AbsoluteTargetSpeed value="25.0"/></SpeedActionTarget>\n              </SpeedAction>\n            </LongitudinalAction>\n          </PrivateAction>\n        </Private>\n        <Private entityRef="Npc1">\n          <PrivateAction>\n            <TeleportAction><Position><WorldPosition x="30.0" y="0.0" z="0.0"/></Position></TeleportAction>\n          </PrivateAction>\n          <PrivateAction>\n            <LongitudinalAction>\n              <SpeedAction>\n                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>\n                <SpeedActionTarget><AbsoluteTargetSpeed value="20.0"/></SpeedActionTarget>\n              </SpeedAction>\n            </LongitudinalAction>\n          </PrivateAction>\n        </Private>\n      </Actions>\n    </Init>\n  </Storyboard>\n</OpenSCENARIO>',
  },
  {
    id: "openscenario-example-2",
    title: "OPENSCENARIO Example 2",
    category: "OPENSCENARIO",
    lang: "openscenario",
    description: "OPENSCENARIO (.xosc) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<OpenSCENARIO>\n  <FileHeader revMajor="1" revMinor="0" date="" description="" author=""/>\n  <Entities>\n    <ScenarioObject name="Ego">\n      <Vehicle name="Ego" vehicleCategory="car"/>\n    </ScenarioObject>\n  </Entities>\n  <Storyboard>\n    <Init>\n      <Actions>\n        <Private entityRef="Ghost">\n          <PrivateAction>\n            <LongitudinalAction>\n              <SpeedAction>\n                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>\n                <SpeedActionTarget>\n                  <AbsoluteTargetSpeed value="-5.0"/>\n                </SpeedActionTarget>\n              </SpeedAction>\n            </LongitudinalAction>\n          </PrivateAction>\n        </Private>\n      </Actions>\n    </Init>\n  </Storyboard>\n</OpenSCENARIO>',
  },
  {
    id: "opensim-example-1",
    title: "OPENSIM Example 1",
    category: "OPENSIM",
    lang: "opensim",
    description: "OPENSIM (.osim) starter model",
    code: '<OpenSimDocument Version="30000">\n        <Model name="gait_3x">\n          <BodySet>\n            <objects>\n              <Body name="pelvis">\n                <mass>11.777</mass>\n                <mass_center>-0.0707 0 0</mass_center>\n                <inertia_xx>0.1028</inertia_xx>\n                <inertia_yy>0.0871</inertia_yy>\n                <inertia_zz>0.0579</inertia_zz>\n                <Joint>\n                  <FreeJoint name="ground_pelvis">\n                    <parent_body>ground</parent_body>\n                    <location_in_parent>0 0.95 0</location_in_parent>\n                    <CoordinateSet>\n                      <objects>\n                        <Coordinate name="pelvis_tilt">\n                          <motion_type>rotational</motion_type>\n                          <default_value>0</default_value>\n                          <range>-1.57 1.57</range>\n                        </Coordinate>\n                      </objects>\n                    </CoordinateSet>\n                  </FreeJoint>\n                </Joint>\n              </Body>\n            </objects>\n          </BodySet>\n        </Model>\n      </OpenSimDocument>',
  },
  {
    id: "opensim-example-2",
    title: "OPENSIM Example 2",
    category: "OPENSIM",
    lang: "opensim",
    description: "OPENSIM (.osim) starter model",
    code: '<OpenSimDocument Version="40000">\n        <Model name="bad_frames">\n          <BodySet>\n            <Body name="femur"><mass>9.3</mass><inertia>0.1 0.1 0.1 0 0 0</inertia></Body>\n          </BodySet>\n          <JointSet>\n            <PinJoint name="hip">\n              <socket_parent_frame>ground</socket_parent_frame>\n              <socket_child_frame>missing_body</socket_child_frame>\n            </PinJoint>\n          </JointSet>\n          <MarkerSet>\n            <Marker name="mk1"><socket_parent_frame>ghost_frame</socket_parent_frame></Marker>\n          </MarkerSet>\n          <WrapObjectSet>\n            <WrapSphere name="wrap1"><socket_parent_frame>ghost_wrap_body</socket_parent_frame><radius>0.03</radius></WrapSphere>\n          </WrapObjectSet>\n          <ForceSet>\n            <Thelen2003Muscle name="m1">\n              <PathPointSet>\n                <PathPoint name="p1"><socket_parent_frame>ground</socket_parent_frame></PathPoint>\n                <PathPoint name="p2"><socket_parent_frame>ghost_muscle_body</socket_parent_frame></PathPoint>\n              </PathPointSet>\n            </Thelen2003Muscle>\n          </ForceSet>\n        </Model>\n      </OpenSimDocument>',
  },
  {
    id: "optical-example-1",
    title: "OPTICAL Example 1",
    category: "OPTICAL",
    lang: "optical",
    description: "OPTICAL (.sor) starter model",
    code: ',\n              radiusMm: 20.0 + rand() * 500.0,\n            },\n          }),\n        },\n        {\n          ruleName: "OpticalLaserToModelicaSource",\n          sourceLang: "optical",\n          targetLang: "modelica",\n          perturbTargetProp: "lambda_nm",\n          makeSource: (i, rand) => ({\n            kind: "OpticalSource",\n            name:',
  },
  {
    id: "optical-example-2",
    title: "OPTICAL Example 2",
    category: "OPTICAL",
    lang: "optical",
    description: "OPTICAL (.sor) starter model",
    code: ",\n            properties: {\n              name:",
  },
  {
    id: "oscal-example-1",
    title: "NIST 800-53 System Security Plan",
    category: "OSCAL",
    lang: "oscal",
    description: "OSCAL (.oscal) starter model",
    code: '{\n  "system-security-plan": {\n    "uuid": "11111111-2222-4333-8444-555555555555",\n    "metadata": {\n      "title": "Flight Telemetry Control SSP",\n      "version": "1.0.0",\n      "oscal-version": "1.1.2"\n    },\n    "import-profile": {\n      "href": "https://nist.gov/oscal/800-53-moderate.json"\n    },\n    "system-characteristics": {\n      "system-name": "Telemetry Gateway",\n      "description": "Zero-trust engineering telemetry broker",\n      "status": {\n        "state": "operational"\n      }\n    }\n  }\n}',
  },
  {
    id: "oscal-example-2",
    title: "OSCAL Control Catalog Fragment",
    category: "OSCAL",
    lang: "oscal",
    description: "OSCAL (.oscal) starter model",
    code: '{\n  "catalog": {\n    "uuid": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",\n    "metadata": {\n      "title": "ICS Security Baseline",\n      "version": "2.0.0",\n      "oscal-version": "1.1.2"\n    },\n    "controls": [\n      {\n        "id": "ac-2",\n        "title": "Account Management"\n      },\n      {\n        "id": "au-2",\n        "title": "Audit Events"\n      }\n    ]\n  }\n}',
  },
  {
    id: "owl2-example-2",
    title: "OWL2 Example 1",
    category: "OWL2",
    lang: "owl2",
    description: "OWL2 (.owl) starter model",
    code: "Prefix(:=<http://example.org/robotics#>)\nOntology(<http://example.org/robotics>\n  Declaration(Class(:Actuator))\n  Declaration(Class(:ServoMotor))\n  SubClassOf(:ServoMotor :Actuator)\n)",
  },
  {
    id: "owl2-example-3",
    title: "OWL2 Example 2",
    category: "OWL2",
    lang: "owl2",
    description: "OWL2 (.owl) starter model",
    code: "Prefix(:=<http://example.org/grid#>)\nOntology(<http://example.org/grid>\n  Declaration(Class(:Bus))\n  Declaration(Class(:Generator))\n  Declaration(ObjectProperty(:connectedTo))\n)",
  },
  {
    id: "pdb-example-1",
    title: "PDB Example 1",
    category: "PDB",
    lang: "pdb",
    description: "PDB (.pdb) starter model",
    code: "HEADER    PLANT SEED PROTEIN                      30-APR-81   1CRN\nTITLE     WATER STRUCTURE OF A HYDROPHOBIC PROTEIN AT ATOMIC RESOLUTION\nHELIX    1  H1 THR A    1  CYS A    4  1\nSHEET    1  S1  2 CYS A   16  ARG A   20  0\nATOM      1  N   THR A   1      17.047  14.099   3.625  1.00 13.79           N\nATOM      2  CA  THR A   1      16.967  12.784   4.338  1.00 10.80           C\nATOM      3  C   THR A   1      15.685  12.755   5.133  1.00  9.19           C\nATOM      4  O   THR A   1      15.268  13.825   5.594  1.00  9.85           O\nHETATM 1001  O   HOH A  47      12.123  14.567   6.789  1.00 15.00           O\nTER    1002      HOH A  47\nCONECT    1    2    3\nEND",
  },
  {
    id: "pdb-example-2",
    title: "PDB Example 2",
    category: "PDB",
    lang: "pdb",
    description: "PDB (.pdb) starter model",
    code: "HEADER    BROKEN                                  01-JAN-26   1BRK\nATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 15.00           N  \nATOM      2  CA  ALA A   1       1.460   0.000   0.000  1.00 15.00           C  \nATOM      3  C   ALA A   1       2.500   1.100   0.000  1.00 15.00           C  \nATOM      4  N   ALA A   2      10.000  10.000  10.000  1.00 15.00           N  \nATOM      5  CA  ALA A   2      11.460  10.000  10.000  1.00 15.00           C  \nATOM      6  C   ALA A   2      12.500  11.100  10.000  1.00 15.00           C  \nEND",
  },
  {
    id: "phreeqc-example-1",
    title: "PHREEQC Example 1",
    category: "PHREEQC",
    lang: "phreeqc",
    description: "PHREEQC (.pqi) starter model",
    code: "SOLUTION 1 Bad\n    temp 25.0\n    pH 18.0\n    Ca 2.0\nEND",
  },
  {
    id: "phreeqc-example-2",
    title: "PHREEQC Example 2",
    category: "PHREEQC",
    lang: "phreeqc",
    description: "PHREEQC (.pqi) starter model",
    code: ',\n              ph: 4.0 + rand() * 5.0,\n            },\n          }),\n        },\n        {\n          ruleName: "PhreeqcPhaseToSysmlAttribute",\n          sourceLang: "phreeqc",\n          targetLang: "sysml2",\n          perturbTargetProp: "saturationIndex",\n          makeSource: (i, rand) => ({\n            kind: "EquilibriumPhase",\n            name:',
  },
  {
    id: "plcopen-example-1",
    title: "PLCOPEN Example 1",
    category: "PLCOPEN",
    lang: "plcopen",
    description: "PLCOPEN (.xml) starter model",
    code: "VAR\n        Start : BOOL := TRUE;\n        Timer1 : TON;\n        Count : INT := 10;\n        Preset : TIME := T#5s;\n      END_VAR\n      IF Start THEN\n        Count := Count + 1;\n      END_IF;",
  },
  {
    id: "plcopen-example-2",
    title: "PLCOPEN Example 2",
    category: "PLCOPEN",
    lang: "plcopen",
    description: "PLCOPEN (.xml) starter model",
    code: "IF Temperature > 100.0 THEN\n        Alarm := TRUE;\n        FanSpeed := 100;\n      ELSIF Temperature > 75.0 THEN\n        Alarm := FALSE;\n        FanSpeed := 50;\n      ELSE\n        Alarm := FALSE;\n        FanSpeed := 0;\n      END_IF;\n\n      FOR i := 1 TO 5 BY 1 DO\n        Total := Total + i;\n      END_FOR;\n\n      TON_1(IN := Alarm, PT := T#2500ms, Q => PumpTrip);",
  },
  {
    id: "plot3d-example-1",
    title: "PLOT3D Example 1",
    category: "PLOT3D",
    lang: "plot3d",
    description: "PLOT3D (.xyz) starter model",
    code: "# Comment line\n      1.5D-2  -2.0d+1  3*0.25\n      ! Another comment\n      4.0E0, 5",
  },
  {
    id: "plot3d-example-2",
    title: "PLOT3D Example 2",
    category: "PLOT3D",
    lang: "plot3d",
    description: "PLOT3D (.xyz) starter model",
    code: "1\n3 2 2\n0.0 1.0 2.0\n0.0 1.0 2.0\n0.0 1.0 2.0\n0.0 0.0 0.0\n1.0 1.0 1.0\n0.0 0.0 0.0\n0.0 0.0 0.0\n0.0 0.0 0.0\n1.0 1.0 1.0\n0.0 0.0 0.0\n1.0 1.0 1.0\n0.0 0.0 0.0",
  },
  {
    id: "plscadd-example-1",
    title: "PLSCADD Example 1",
    category: "PLSCADD",
    lang: "plscadd",
    description: "PLSCADD (.pol) starter model",
    code: "LINE Line_230kV voltage_kv=230 freq=60\nCONDUCTOR Drake_795 weight_n_per_m=16.0 r_ohm_per_km=0.072 gmr_m=0.0114 rated_tension_n=140000\nSTRUCTURE T101 station_m=0 x=0 y=0 z_base=100 height_m=30 phase_spacing_m=6.0\nSTRUCTURE T102 station_m=300 x=300 y=0 z_base=100 height_m=30 phase_spacing_m=6.0\nSPAN S1 from=T101 to=T102 conductor=Drake_795 tension_n=30000 min_clearance_m=8.0\nTERRAIN 150 0 102.5",
  },
  {
    id: "plscadd-example-2",
    title: "PLSCADD Example 2",
    category: "PLSCADD",
    lang: "plscadd",
    description: "PLSCADD (.pol) starter model",
    code: "LINE L230 voltage_kv=230\nCONDUCTOR Drake weight_n_per_m=16.0 r_ohm_per_km=0.072 gmr_m=0.0114\nSTRUCTURE T1 x=0 y=0 height_m=30\nSTRUCTURE T2 x=300 y=0 height_m=30\nSPAN S1 from=T1 to=T2 conductor=Drake tension_n=30000",
  },
  {
    id: "powerfactory-example-1",
    title: "POWERFACTORY Example 1",
    category: "POWERFACTORY",
    lang: "powerfactory",
    description: "POWERFACTORY (.dz) starter model",
    code: 'ElmTerm "Bus1" { uknom=220.0 fnom=50.0 }\n    ElmTerm "Bus2" { uknom=220.0 fnom=50.0 }\n    ElmLne "L1" { bus1="Bus1" bus2="Bus2" dline=40.0 r1=0.08 x1=0.32 b1=3.5 }\n    ElmSym "G1" { bus1="Bus1" pgini=200.0 qgini=30.0 usetp=1.03 }\n    ElmLod "Ld1" { bus1="Bus2" plini=180.0 qlini=45.0 }',
  },
  {
    id: "powerfactory-example-2",
    title: "POWERFACTORY Example 2",
    category: "POWERFACTORY",
    lang: "powerfactory",
    description: "POWERFACTORY (.dz) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<PowerFactory version="2024">\n  <DataObject class="ElmTerm" loc_name="GridBus"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>\n  <DataObject class="ElmTerm" loc_name="LoadBus"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>\n\n  <DataObject class="ElmLne" loc_name="Feeder">\n    <bus1>GridBus</bus1>\n    <bus2>LoadBus</bus2>\n    <dline>15.0</dline>\n    <r1>1.50</r1>\n    <x1>4.50</x1>\n    <b1>10.0</b1>\n  </DataObject>\n\n  <DataObject class="ElmSym" loc_name="Gen1">\n    <bus1>GridBus</bus1>\n    <pgini>100.0</pgini>\n    <qgini>20.0</qgini>\n    <usetp>1.05</usetp>\n  </DataObject>\n\n  <DataObject class="ElmLod" loc_name="Load1">\n    <bus1>LoadBus</bus1>\n    <plini>40.0</plini>\n    <qlini>10.0</qlini>\n  </DataObject>\n</PowerFactory>',
  },
  {
    id: "powerworld-example-1",
    title: "POWERWORLD Example 1",
    category: "POWERWORLD",
    lang: "powerworld",
    description: "POWERWORLD (.aux) starter model",
    code: '// 3-Bus IEEE Test Case in PowerWorld AUX format\nDATA (Bus, [BusNum, BusName, BusNomVolt, BusPUVolt, BusAngle, BusSlack])\n{\n  1 "Slack_138" 138.0 1.02 0.0 YES\n  2 "Gen_138"   138.0 1.01 2.5 NO\n  3 "Load_138"  138.0 0.98 -3.1 NO\n}\n\nDATA (Gen, [BusNum, GenID, GenStatus, GenMW, GenMVR, GenMWMax, GenMWMin, GenVoltSet])\n{\n  1 "1" Closed 150.0 25.0 300.0 10.0 1.02\n  2 "1" Closed 100.0 15.0 200.0  0.0 1.01\n}\n\nDATA (Load, [BusNum, LoadID, LoadStatus, LoadMW, LoadMVR])\n{\n  3 "1" Closed 245.0 40.0\n}\n\nDATA (Branch, [BusNumFrom, BusNumTo, LineCircuit, LineStatus, LineR, LineX, LineC, LineAMVA, LineXfmr])\n{\n  1 2 "1" Closed 0.01 0.05 0.02 250.0 NO\n  2 3 "1" Closed 0.02 0.08 0.03 250.0 NO\n  1 3 "1" Closed 0.015 0.06 0.01 200.0 YES\n}\n\nDATA (Contingency, [CTGName, CTGSkip])\n{\n  "L_1_3_OUT" NO\n}\n\nSCRIPT\n{\n  EnterMode(RUN);\n  SolvePowerFlow(RECTNEWT);\n}',
  },
  {
    id: "powerworld-example-2",
    title: "POWERWORLD Example 2",
    category: "POWERWORLD",
    lang: "powerworld",
    description: "POWERWORLD (.aux) starter model",
    code: 'DATA (Bus, [BusNum, BusName, BusNomVolt, BusSlack])\n{\n  1 "Slack" 230.0 YES\n  2 "Load" 230.0 NO\n}\nDATA (Branch, [BusNumFrom, BusNumTo, LineCircuit, LineR, LineX, LineAMVA])\n{\n  1 2 "1" 0.01 0.05 200.0\n}',
  },
  {
    id: "pscad-example-2",
    title: "PSCAD Example 1",
    category: "PSCAD",
    lang: "pscad",
    description: "PSCAD (.pscx) starter model",
    code: '<project name="ThreePhaseSource" version="4.6">\n  <settings frequency="60.0" timeStep="50e-6" finishTime="0.5" />\n  <buses>\n    <bus id="1" name="POI_230kV" baseKv="230.0" />\n  </buses>\n  <sources>\n    <source id="S1" bus="1" vPeakKv="187.8" frequency="60.0" rOhm="1.2" lH="0.025" />\n  </sources>\n</project>',
  },
  {
    id: "pscad-example-3",
    title: "PSCAD Example 2",
    category: "PSCAD",
    lang: "pscad",
    description: "PSCAD (.pscx) starter model",
    code: '<project name="HVDC_Link" version="4.6">\n  <settings frequency="60.0" timeStep="25e-6" finishTime="1.0" />\n  <buses>\n    <bus id="1" name="AC_Rectifier" baseKv="345.0" />\n    <bus id="2" name="AC_Inverter" baseKv="345.0" />\n  </buses>\n</project>',
  },
  {
    id: "pslf-example-1",
    title: "PSLF Example 1",
    category: "PSLF",
    lang: "pslf",
    description: "PSLF (.epc) starter model",
    code: "case 'No Slack Case'\nb 1 'BUS1' 230.0 1 1 1 1.0 0.0 1.1 0.9\nb 2 'BUS2' 230.0 1 1 1 1.0 0.0 1.1 0.9\nln 1 2 '1' 1 0.01 0.1 0.0 100.0 100.0 100.0",
  },
  {
    id: "pslf-example-2",
    title: "PSLF Example 2",
    category: "PSLF",
    lang: "pslf",
    description: "PSLF (.epc) starter model",
    code: "case 'Dangling Branch Case'\nb 1 'BUS1' 230.0 3 1 1 1.0 0.0 1.1 0.9\nln 1 99 '1' 1 0.01 0.1 0.0 100.0 100.0 100.0",
  },
  {
    id: "psse-example-1",
    title: "PSSE Example 1",
    category: "PSSE",
    lang: "psse",
    description: "PSSE (.raw) starter model",
    code: "/ PSS/E CONTINGENCY DATA SPECIFICATION\nCONTINGENCY 'LINE_1_2' 'Line 1-2 Outage'\n  OPEN BRANCH FROM BUS 1 TO BUS 2 CKT '1'\nEND\n\nCONTINGENCY 'GEN2_AND_LINE23' 'Trip Gen 2 and Line 2-3'\n  OPEN BRANCH FROM BUS 2 TO BUS 3 CKT '1'\n  TRIP GENERATOR BUS 2 ID '1'\nEND\n\nCONTINGENCY 'BUS_4_OUTAGE' 'Bus 4 Substation Clearance'\n  DISCONNECT BUS 4\nEND\n\nEND",
  },
  {
    id: "psse-example-2",
    title: "PSSE Example 2",
    category: "PSSE",
    lang: "psse",
    description: "PSSE (.raw) starter model",
    code: "/ PSS/E MONITORED ELEMENTS SPECIFICATION\nMONITOR VOLTAGE RANGE BUSES 1 14 0.90 1.10\nMONITOR BRANCH FROM BUS 1 TO BUS 2 CKT '1'\nMONITOR BRANCHES IN SUBSYSTEM 'BULK_SYSTEM'\nMONITOR TIE LINES",
  },
  {
    id: "pypsa-example-1",
    title: "PYPSA Example 1",
    category: "PYPSA",
    lang: "pypsa",
    description: "PYPSA (.pypsa) starter model",
    code: "network EU_Grid baseMva=100\nbus North v_nom=380 carrier=AC\nbus South v_nom=380 carrier=AC\ngenerator Wind_North bus=North carrier=wind p_nom=500 marginal_cost=0 capital_cost=1200\ngenerator Gas_South bus=South carrier=gas p_nom=400 marginal_cost=45 capital_cost=600\nload Load_South bus=South p_set=600\nline L_NS bus0=North bus1=South r=2.5 x=25.0 s_nom=800\nlink HVDC_NS bus0=North bus1=South p_nom=200 efficiency=0.97\nstorage_unit BESS_South bus=South p_nom=100 max_hours=4 efficiency_store=0.92 efficiency_dispatch=0.92 standing_loss=0.001",
  },
  {
    id: "pypsa-example-2",
    title: "PYPSA Example 2",
    category: "PYPSA",
    lang: "pypsa",
    description: "PYPSA (.pypsa) starter model",
    code: "bus North v_nom=380\nbus South v_nom=380\ngenerator G1 bus=North p_nom=200\nload L1 bus=South p_set=150\nline Line1 bus0=North bus1=South r=1.0 x=10.0\nstorage_unit BESS bus=South p_nom=50 max_hours=4 efficiency_store=0.9 efficiency_dispatch=0.9",
  },
  {
    id: "qif-example-1",
    title: "QIF Example 1",
    category: "QIF",
    lang: "qif",
    description: "QIF (.qif) starter model",
    code: 'QIF 3.0.0 qpId="f0e1d2c3-b4a5-4678-9101-112131415161"\n      HEADER author="AeroQuality" application="MSX-QIF" units="mm" partName="TurbineHousing"\n      DATUM A id=D1 feature=F_PLANE\n      DATUM B id=D2 feature=F_BORE\n      FEATURE F_PLANE Plane "MountingFace" step="#20" points=4 location=(0,0,0) normal=(0,0,1)\n      FEATURE F_BORE Cylinder "PilotBore" size=40.0 upperSizeTol=0.04 lowerSizeTol=0.0 step="#25" points=8 internal=true\n      DEVICE CMM_MAIN CMM "Hexagon_Global" uncertainty=0.0012\n      RULE minTur=4.0 Plane=4 Cylinder=6\n      CHARACTERISTIC C_POS Position "PilotBore_Pos" balloon=1 zone=0.04 diametrical=true material=MMC datums=[A,B(MMC)] features=[F_BORE] device=CMM_MAIN composite=(zone=0.015, material=MMC, datums=[A])\n      STEP S1 step=1 feature=F_BORE characteristic=C_POS device=CMM_MAIN points=8\n      ACTUAL ACT1 characteristic=C_POS serial="SN-500" value=0.055 actualSize=40.02 status=PASS deviation=(0.03,0.046,0)',
  },
  {
    id: "qif-example-2",
    title: "QIF Example 2",
    category: "QIF",
    lang: "qif",
    description: "QIF (.qif) starter model",
    code: "# SerialNumber, TestId, Type, Nominal, LowLimit, HighLimit, Measured, Unit, Status\nSN-2026-0001, R12, RESISTANCE, 100.0, 95.0, 105.0, 99.8, Ohm, PASS\nSN-2026-0002, R12, RESISTANCE, 100.0, 95.0, 105.0, 100.2, Ohm, PASS\nSN-2026-0003, R12, RESISTANCE, 100.0, 95.0, 105.0, 100.1, Ohm, PASS\nSN-2026-0004, R12, RESISTANCE, 100.0, 95.0, 105.0, 99.9, Ohm, PASS\nSN-2026-0005, R12, RESISTANCE, 100.0, 95.0, 105.0, 100.0, Ohm, PASS\nSN-2026-0001, C45, CAPACITANCE, 10.0, 8.0, 12.0, 10.1, uF, PASS\nSN-2026-0002, C45, CAPACITANCE, 10.0, 8.0, 12.0, 9.9, uF, PASS\nSN-2026-0003, C45, CAPACITANCE, 10.0, 8.0, 12.0, 10.0, uF, PASS\nSN-2026-0004, C45, CAPACITANCE, 10.0, 8.0, 12.0, 10.2, uF, PASS\nSN-2026-0005, C45, CAPACITANCE, 10.0, 8.0, 12.0, 10.0, uF, PASS",
  },
  {
    id: "ran-example-1",
    title: "RAN Example 1",
    category: "RAN",
    lang: "ran",
    description: "RAN (.adf) starter model",
    code: "REVNUM: 1.01\nPATTYP: C\nDESCR1: 65deg 18dBi Dual-Pol Base Station Antenna\nDESCR2: 1710-2170MHz\nMANUF: ModelScript Wireless\nMODEL: MSX-HEX-65-18\nGAIN: 18.0\nGAINU: DBI\nFRQREC: 1710.0 2170.0\nPOLARZ: D\nDTILTE: 2.0\nDTILTM: 0.0\nNOAVAL: 13\n0.0 0.0\n30.0 2.8\n32.5 3.0\n60.0 12.0\n90.0 22.0\n120.0 25.0\n150.0 28.0\n180.0 30.0\n210.0 28.0\n240.0 25.0\n270.0 22.0\n300.0 12.0\n330.0 2.8\nNOEVAL: 9\n0.0 0.0\n3.5 3.0\n7.0 12.0\n15.0 20.0\n30.0 25.0\n90.0 30.0\n270.0 30.0\n345.0 20.0\n356.5 3.0",
  },
  {
    id: "ran-example-2",
    title: "RAN Example 2",
    category: "RAN",
    lang: "ran",
    description: "RAN (.adf) starter model",
    code: "NAME CellSector_Panel\nFREQUENCY 1900\nGAIN 17.5\nTILT 4.0\nPOLARIZATION V\nHORIZONTAL 5\n0 0.0\n32.5 3.0\n90 20.0\n180 28.0\n270 20.0\nVERTICAL 5\n0 0.0\n3.5 3.0\n10 15.0\n90 25.0\n270 25.0",
  },
  {
    id: "relap5-example-1",
    title: "RELAP5 Example 1",
    category: "RELAP5",
    lang: "relap5",
    description: "RELAP5 (.i) starter model",
    code: "* ====================================================================\n* PWR Primary Loop Thermal-Hydraulics & Point Kinetics Model\n* ====================================================================\n100 PWR 4-Loop Reactor Primary System\n101 new transnt\n* Time step control: endTime, minDt, maxDt, minorFreq, majorFreq\n201 10.0 1.0e-5 0.01 100 1000\n* Trips\n2060001 p-100010000 gt 1.60e7 l\n2060002 time gt 5.0 l\n2060003 1 or 2 l\n* Hydrodynamic Volumes (300-series)\n* 1. Reactor Core Channel\n1000000 CoreChannel pipe\n1000101 4.5 3.8 17.1\n1000201 0.0 3.8\n1000301 1.5e-5 0.012\n1000501 1.55e7 580.0 0.0\n* 2. Upper Plenum\n1100000 UpperPlenum branch\n1100101 8.0 2.5 20.0\n1100201 0.0 2.5\n1100301 2.0e-5 0.50\n1100501 1.54e7 595.0 0.0\n* Hydrodynamic Junctions\n1050000 CoreToUpper snglj\n1050101 100 110 4.5\n1050102 0.15 0.25\n1050201 4.5 0.0\n* Heat Structures (Fuel Cladding)\n10100000 5 1\n10100101 16.5 2.1e6\n10100201 100 100\n* Reactor Point Kinetics (600-series)\n6000000 point 2.0e-5 0.0065 3000.0e6\n6000001 0.0124 0.000215\n6000002 0.0305 0.001424\n6000003 0.1110 0.001274\n6000004 0.3010 0.002568\n6000005 1.1400 0.000748\n6000006 3.0100 0.000271\n6000010 -2.5e-5 -1.0e-4\n. end",
  },
  {
    id: "relap5-example-2",
    title: "RELAP5 Example 2",
    category: "RELAP5",
    lang: "relap5",
    description: "RELAP5 (.i) starter model",
    code: "100 PWR Primary Loop Model\n101 new transnt\n1000000 CoreChannel pipe\n1000101 4.5 3.8 17.1\n1000501 1.55e7 580.0 0.0\n1100000 UpperPlenum branch\n1100101 8.0 2.5 20.0\n1100501 1.54e7 595.0 0.0\n1050000 CoreToUpper snglj\n1050101 100 110 4.5\n1050102 0.15 0.25\n1050201 4.5 0.0\n6000000 point 2.0e-5 0.0065 3000.0e6\n6000001 0.0124 0.000215\n6000002 0.0305 0.001424\n6000003 0.1110 0.001274\n6000004 0.3010 0.002568\n6000005 1.1400 0.000748\n6000006 3.0100 0.000271\n. end",
  },
  {
    id: "reqif-example-1",
    title: "REQIF Example 1",
    category: "REQIF",
    lang: "reqif",
    description: "REQIF (.reqif) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<REQ-IF xmlns="http://www.omg.org/spec/ReqIF/20110401/reqif.xsd">\n  <THE-HEADER>\n    <REQ-IF-HEADER IDENTIFIER="H1"><TITLE>Entailment Pass Test</TITLE></REQ-IF-HEADER>\n  </THE-HEADER>\n  <CORE-CONTENT>\n    <REQ-IF-CONTENT>\n      <SPEC-OBJECTS>\n        <SPEC-OBJECT IDENTIFIER="REQ-MAX-POWER" LONG-NAME="Total Power">\n          <VALUES>\n            <ATTRIBUTE-VALUE-STRING>\n              <THE-VALUE>Total electrical power consumption must be &lt;= 150 kW.</THE-VALUE>\n            </ATTRIBUTE-VALUE-STRING>\n          </VALUES>\n        </SPEC-OBJECT>\n        <SPEC-OBJECT IDENTIFIER="REQ-MOTOR-POWER" LONG-NAME="Motor Power">\n          <VALUES>\n            <ATTRIBUTE-VALUE-STRING>\n              <THE-VALUE>Traction motor power consumption must be &lt;= 120 kW.</THE-VALUE>\n            </ATTRIBUTE-VALUE-STRING>\n          </VALUES>\n        </SPEC-OBJECT>\n      </SPEC-OBJECTS>\n      <SPECIFICATIONS>\n        <SPECIFICATION IDENTIFIER="SPEC-01">\n          <CHILDREN>\n            <SPEC-HIERARCHY IDENTIFIER="H1">\n              <OBJECT><SPEC-OBJECT-REF>REQ-MAX-POWER</SPEC-OBJECT-REF></OBJECT>\n              <CHILDREN>\n                <SPEC-HIERARCHY IDENTIFIER="H2">\n                  <OBJECT><SPEC-OBJECT-REF>REQ-MOTOR-POWER</SPEC-OBJECT-REF></OBJECT>\n                </SPEC-HIERARCHY>\n              </CHILDREN>\n            </SPEC-HIERARCHY>\n          </CHILDREN>\n        </SPECIFICATION>\n      </SPECIFICATIONS>\n    </REQ-IF-CONTENT>\n  </CORE-CONTENT>\n</REQ-IF>',
  },
  {
    id: "reqif-example-2",
    title: "REQIF Example 2",
    category: "REQIF",
    lang: "reqif",
    description: "REQIF (.reqif) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<REQ-IF xmlns="http://www.omg.org/spec/ReqIF/20110401/reqif.xsd">\n  <THE-HEADER>\n    <REQ-IF-HEADER IDENTIFIER="H1"><TITLE>Entailment Fail Test</TITLE></REQ-IF-HEADER>\n  </THE-HEADER>\n  <CORE-CONTENT>\n    <REQ-IF-CONTENT>\n      <SPEC-OBJECTS>\n        <SPEC-OBJECT IDENTIFIER="REQ-PARENT-SPEED" LONG-NAME="Parent Speed">\n          <VALUES>\n            <ATTRIBUTE-VALUE-STRING>\n              <THE-VALUE>Vehicle speed must be &lt;= 120 km/h.</THE-VALUE>\n            </ATTRIBUTE-VALUE-STRING>\n          </VALUES>\n        </SPEC-OBJECT>\n        <SPEC-OBJECT IDENTIFIER="REQ-CHILD-SPEED" LONG-NAME="Child Speed">\n          <VALUES>\n            <ATTRIBUTE-VALUE-STRING>\n              <THE-VALUE>Subsystem speed may reach &lt;= 140 km/h.</THE-VALUE>\n            </ATTRIBUTE-VALUE-STRING>\n          </VALUES>\n        </SPEC-OBJECT>\n      </SPEC-OBJECTS>\n      <SPEC-RELATIONS>\n        <SPEC-RELATION IDENTIFIER="REL-01" LONG-NAME="refines">\n          <SOURCE><SPEC-OBJECT-REF>REQ-CHILD-SPEED</SPEC-OBJECT-REF></SOURCE>\n          <TARGET><SPEC-OBJECT-REF>REQ-PARENT-SPEED</SPEC-OBJECT-REF></TARGET>\n        </SPEC-RELATION>\n      </SPEC-RELATIONS>\n    </REQ-IF-CONTENT>\n  </CORE-CONTENT>\n</REQ-IF>',
  },
  {
    id: "rinex-example-1",
    title: "RINEX 3.04 GNSS Observation Header",
    category: "RINEX v2",
    lang: "rinex",
    description: "RINEX v2 (.obs) starter model",
    code: "     3.04           OBSERVATION DATA    M (MIXED)           RINEX VERSION / TYPE\nModelScript GNSS    20250101 000000 UTC                     PGM / RUN BY / DATE\nSTATION_01                                                  MARKER NAME\n  4000000.0000  1000000.0000  4800000.0000                  APPROX POSITION XYZ\nG    4 C1C L1C D1C S1C                                      SYS / # / OBS TYPES\n  2025     1     1     0     0    0.0000000     GPS         TIME OF FIRST OBS\n                                                            END OF HEADER\n> 2025 01 01 00 00  0.0000000  0  2\nG01  21456789.123   112754321.456       -1234.567          45.000\nG05  22123456.789   116258901.234        2345.678          42.500",
  },
  {
    id: "rinex-example-2",
    title: "Dual-Frequency GPS Epoch Sample",
    category: "RINEX v2",
    lang: "rinex",
    description: "RINEX v2 (.obs) starter model",
    code: "     3.04           OBSERVATION DATA    G (GPS)             RINEX VERSION / TYPE\nSTATION_02                                                  MARKER NAME\nG    4 C1C L1C C2W L2W                                      SYS / # / OBS TYPES\n                                                            END OF HEADER\n> 2025 02 15 12 30  0.0000000  0  2\nG07  20512345.100   107792100.200    20512349.400    83993840.100\nG12  23104567.800   121415200.500    23104571.200    94609250.300",
  },
  {
    id: "rocets-example-1",
    title: "ROCETS Example 1",
    category: "ROCETS",
    lang: "rocets",
    description: "ROCETS (.roc) starter model",
    code: 'DECK: SSME_Powerhead\nTITLE: "Space Shuttle Main Engine Gas Generator Powerhead Cycle"\n\nCOMPONENTS:\n  OPUMP TYPE=PUMP TITLE="Low Pressure LOX Boost Pump" X=120 Y=150\n    PARAMS: DELTA_P=2.5E6, ETA=0.78, RHO=1140.0\n    PORTS: IN_P=0.3E6, OUT_P=2.8E6, MDOT=450.0\n\n  FPUMP TYPE=PUMP TITLE="High Pressure Fuel Pump" X=120 Y=320\n    PARAMS: DELTA_P=45.0E6, ETA=0.74, RHO=71.0\n    PORTS: IN_P=2.0E6, OUT_P=47.0E6, MDOT=75.0\n\n  TURB01 TYPE=TURBINE TITLE="Fuel Turbopump Turbine" X=350 Y=320\n    PARAMS: PR=1.65, ETA=0.76, T_IN=980.0\n    PORTS: IN_P=35.0E6, OUT_P=21.2E6, MDOT=72.0\n\n  SHAFT01 TYPE=SHAFT TITLE="HPFTP High Speed Shaft" X=240 Y=320\n    PARAMS: INERTIA=0.12, SPEED_RPM=34000.0, MAX_RPM=42000.0\n    S0: SPEED_RPM=34000.0\n\n  CHAMBER TYPE=CHAMBER TITLE="Main Combustion Chamber & Nozzle" X=600 Y=250\n    PARAMS: PC=20.5E6, MR=6.0, AT=0.082, EPS=77.5, VC=0.045\n    S0: PC=20.5E6\n\n  MAIN_VALVE TYPE=VALVE TITLE="Main Oxidizer Valve" X=450 Y=150\n    PARAMS: CV=0.005, POSITION=1.0\n\nCONNECTIONS:\n  OPUMP.OUT_P -> MAIN_VALVE.IN_P\n  MAIN_VALVE.OUT_P -> CHAMBER.IN_OX\n  FPUMP.OUT_P -> CHAMBER.IN_FUEL\n  TURB01.OUT_P -> CHAMBER.IN_GAS\n  SHAFT01.TORQUE_TURB -> TURB01.TORQUE\n  SHAFT01.TORQUE_PUMP -> FPUMP.TORQUE',
  },
  {
    id: "rocets-example-2",
    title: "ROCETS Example 2",
    category: "ROCETS",
    lang: "rocets",
    description: "ROCETS (.roc) starter model",
    code: "MAP: HPFTP_PUMP_MAP\nRPM: 20000, 30000, 40000\nFLOW_KGS: 40, 60, 80, 100\nHEAD:\n  1800, 1750, 1680, 1580\n  3800, 3720, 3600, 3450\n  6200, 6100, 5950, 5700\nEFFICIENCY:\n  0.65, 0.74, 0.77, 0.72\n  0.68, 0.78, 0.81, 0.76\n  0.66, 0.76, 0.79, 0.73",
  },
  {
    id: "rtds-example-1",
    title: "RTDS Example 1",
    category: "RTDS",
    lang: "rtds",
    description: "RTDS (.dft) starter model",
    code: "CASE HVDC_HIL_Test\nTIME_STEP 50e-6\nFINISH_TIME 0.2\nFREQUENCY 60\nSUBSYSTEM 1\nCOMPONENT SOURCE SRC1 nodes=BUS1,0 V=138000\nCOMPONENT R R_LINE nodes=BUS1,BUS2 R=0.5\nCOMPONENT L L_LINE nodes=BUS2,BUS3 L=0.01\nCOMPONENT C C_SHUNT nodes=BUS3,0 C=1e-5",
  },
  {
    id: "rtds-example-2",
    title: "RTDS Example 2",
    category: "RTDS",
    lang: "rtds",
    description: "RTDS (.dft) starter model",
    code: "CASE EMT_Sub1\nTIME_STEP 50e-6\nCOMPONENT SOURCE VSRC nodes=N1,0 V=1000\nCOMPONENT R R1 nodes=N1,N2 R=2.0\nCOMPONENT L L1 nodes=N2,N3 L=0.005\nCOMPONENT C C1 nodes=N3,0 C=1e-6",
  },
  {
    id: "sbml-example-2",
    title: "SBML Example 1",
    category: "SBML",
    lang: "sbml",
    description: "SBML (.sbml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core" level="3" version="2">\n  <model id="DecayModel">\n    <listOfCompartments><compartment id="cell" size="1" constant="true"/></listOfCompartments>\n    <listOfSpecies><species id="A" compartment="cell" initialAmount="10" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/></listOfSpecies>\n  </model>\n</sbml>',
  },
  {
    id: "sbml-example-3",
    title: "SBML Example 2",
    category: "SBML",
    lang: "sbml",
    description: "SBML (.sbml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core" level="3" version="2">\n  <model id="EnzymeKinetics">\n    <listOfCompartments><compartment id="c1" size="1" constant="true"/></listOfCompartments>\n    <listOfSpecies><species id="S" compartment="c1" initialConcentration="5.0" hasOnlySubstanceUnits="false" boundaryCondition="false" constant="false"/></listOfSpecies>\n  </model>\n</sbml>',
  },
  {
    id: "sbol-example-1",
    title: "SBOL Example 1",
    category: "SBOL",
    lang: "sbol",
    description: "SBOL (.sbol) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#" xml:base="http://example.org/circuit#">\n  <sbol:Sequence displayId="seq_cds" encoding="IUPAC_DNA">\n    <sbol:elements>ATGAAAGCAATTTTCGTACTGAAAGGTTGGTGGCGGTAA</sbol:elements>\n  </sbol:Sequence>\n  <sbol:Component displayId="prom1" name="Constitutive Promoter" role="SO:0000167"/>\n  <sbol:Component displayId="gfp" name="GFP Reporter" role="SO:0000316" hasSequence="seq_cds" initialConcentration="1.0"/>\n  <sbol:Interaction displayId="prod_gfp" type="SBO:0000589">\n    <sbol:Participation participant="gfp" role="SBO:0000011"/>\n  </sbol:Interaction>\n</rdf:RDF>',
  },
  {
    id: "sbol-example-2",
    title: "SBOL Example 2",
    category: "SBOL",
    lang: "sbol",
    description: "SBOL (.sbol) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#">\n  <sbol:Component displayId="A" name="Activator" role="SO:0000316" initialConcentration="1.0" basalRate="0.1" maxExpressionRate="5.0" degradationRate="0.5"/>\n  <sbol:Component displayId="B" name="Repressed" role="SO:0000316" initialConcentration="2.0" basalRate="0.1" maxExpressionRate="5.0" degradationRate="0.5"/>\n\n  <sbol:Interaction displayId="rep_A_B" type="SBO:0000169" K="1.5" n="2.0" alpha="5.0">\n    <sbol:Participation participant="A" role="SBO:0000020"/>\n    <sbol:Participation participant="B" role="SBO:0000642"/>\n  </sbol:Interaction>\n</rdf:RDF>',
  },
  {
    id: "scad-example-2",
    title: "SCAD Example 1",
    category: "SCAD",
    lang: "scad",
    description: "SCAD (.scad) starter model",
    code: 'arm_length = 200;\nwidth = 24;\nthickness = 8;\n\n// Hub support tagged port\ntag_port("fixed_hub", "fixed_support", [0, 0, 1]) {\n  cube([40, 40, 20], center = true);\n}\n\n// Fluent chained arm with fillet\ncube([arm_length, width, thickness])\n  .fillet(2.0)\n  .translate([20, 0, 0]);\n\n// Motor mount module\nmodule motor_flange(dia = 28) {\n  difference() {\n    cylinder(r = dia / 2 + 4, h = 12);\n    cylinder(r = dia / 2, h = 14);\n  }\n}\n\n// Tagged motor mount\ntag_port("motor_mount", "mechanical_flange", [0, 1, 0])\n  translate([arm_length + 20, 0, 0])\n    motor_flange(28);',
  },
  {
    id: "scad-example-3",
    title: "SCAD Example 2",
    category: "SCAD",
    lang: "scad",
    description: "SCAD (.scad) starter model",
    code: "hoisted_box(double_val(10));\nrotate(a = 45, v = [0, 1, 0])\n  translate(v = [5, 0, 0])\n    scale(v = [1, 2, 1])\n      mirror(v = [1, 0, 0])\n        linear_extrude(height = 15, twist = 30, scale = 0.8) {\n          difference() {\n            square([20, 20], center = true);\n            circle(r = 4);\n          }\n        }\nmodule hoisted_box(s = default_size) {\n  cube([s, s, s]);\n}\nfunction double_val(x) = x * 2;\ndefault_size = 12;",
  },
  {
    id: "scale-example-1",
    title: "SCALE Example 1",
    category: "SCALE",
    lang: "scale",
    description: "SCALE (.scale) starter model",
    code: "' PWR UO2 Pin Cell Benchmark\n=csas6\nPWR 3.5 wt% UO2 Pin Cell\nv7.1-252\nread comp\n  uo2 1 den=10.41 1.0 900.0 92235 3.5 92238 96.5 end\n  zirc4 3 den=6.56 1.0 600.0 end\n  h2o 2 den=0.72 1.0 580.0 end\nend comp\nread celldata\n  latticecell squarepitch pitch=1.26 2 fuelr=0.4096 1 cladr=0.475 3 end\nend celldata\nread param\n  npg=2000 gen=250 nsk=50\nend param\nread geom\n  global unit 1\n  cylinder 1 0.4096 182.88 -182.88\n  cylinder 2 0.4750 182.88 -182.88\n  cuboid 3 0.63 -0.63 0.63 -0.63 182.88 -182.88\n  media 1 1 1\n  media 3 1 2 -1\n  media 2 1 3 -2\n  boundary 3\nend geom\nread bounds\n  all=mirror\nend bounds\nend",
  },
  {
    id: "scale-example-2",
    title: "SCALE Example 2",
    category: "SCALE",
    lang: "scale",
    description: "SCALE (.scale) starter model",
    code: "=csas5\n2x2 Fuel Assembly Array\nv7-238\nread comp\n  uo2 1 den=10.4 1.0 900.0 end\n  h2o 2 den=1.0 1.0 300.0 end\nend comp\nread geom\n  unit 1\n  cylinder 1 0.41 10.0 -10.0\n  cuboid 2 0.63 -0.63 0.63 -0.63 10.0 -10.0\n  media 1 1 1\n  media 2 1 2 -1\n  boundary 2\n  unit 2\n  sphere 1 0.25\n  media 2 1 1\n  boundary 1\n  global unit 10\n  cuboid 1 1.26 -1.26 1.26 -1.26 10.0 -10.0\n  array 1 1\n  hole 2 origin x=0.0 y=0.0 z=0.0\n  boundary 1\nend geom\nread array\n  ara=1 nux=2 nuy=2 nuz=1\n  fill 4*1 end fill\nend array\nend",
  },
  {
    id: "scl-example-1",
    title: "SCL Example 1",
    category: "SCL",
    lang: "scl",
    description: "SCL (.scd) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<SCL xmlns="http://www.iec.ch/61850/2003/SCL" version="2007" revision="B">\n  <Header id="DAE_AUTOMATION_TEST" version="1.0" revision="0"/>\n  <Substation name="NORTH_SUB">\n    <VoltageLevel name="110kV">\n      <Bay name="BAY1">\n        <ConductingEquipment name="QA1" type="CBR">\n          <Terminal name="T1" connectivityNode="NORTH_SUB/110kV/BAY1/CN1"/>\n        </ConductingEquipment>\n        <ConductingEquipment name="QB1" type="DIS">\n          <Terminal name="T1" connectivityNode="NORTH_SUB/110kV/BAY1/CN2"/>\n        </ConductingEquipment>\n      </Bay>\n    </VoltageLevel>\n  </Substation>\n  <IED name="IED_PROT">\n    <AccessPoint name="AP1">\n      <Server>\n        <LDevice inst="LD0">\n          <LN0 lnClass="LLN0" inst="" lnType="T_LLN0"/>\n          <LN lnClass="XCBR" inst="1" lnType="T_XCBR"/>\n          <LN lnClass="PTOC" inst="1" lnType="T_PTOC"/>\n          <LN lnClass="MMXU" inst="1" lnType="T_MMXU"/>\n        </LDevice>\n      </Server>\n    </AccessPoint>\n  </IED>\n</SCL>',
  },
  {
    id: "scl-example-2",
    title: "SCL Example 2",
    category: "SCL",
    lang: "scl",
    description: "SCL (.scd) starter model",
    code: '<?xml version="1.0"?>\n<SCL xmlns="http://www.iec.ch/61850/2003/SCL">\n  <Header id="TEST_SCL" version="1.0" revision="0"/>\n  <IED name="BAD_IED">\n    <AccessPoint name="AP1">\n      <Server>\n        <LDevice inst="LD0">\n          <LN lnClass="XCBR" inst="1" lnType="T_XCBR"/>\n        </LDevice>\n      </Server>\n    </AccessPoint>\n  </IED>\n</SCL>',
  },
  {
    id: "sdl-example-1",
    title: "SDL-88 Example 1",
    category: "SDL-88",
    lang: "sdl",
    description: "SDL-88 (.sdl) starter model",
    code: "/* Header comment */\n      SYSTEM OneShot;\n        SIGNAL Halt;\n        BLOCK B;\n          PROCESS P;\n            START;\n              NEXTSTATE Running;\n            STATE Running;\n              INPUT Halt;\n                /* Stop process */\n                STOP;\n            ENDSTATE Running;\n          ENDPROCESS P;\n        ENDBLOCK B;\n      ENDSYSTEM OneShot;",
  },
  {
    id: "sdl-example-2",
    title: "SDL-88 Example 2",
    category: "SDL-88",
    lang: "sdl",
    description: "SDL-88 (.sdl) starter model",
    code: "SYSTEM TrafficController;\n  SIGNAL Tick, Green, Red;\n  BLOCK Controller REFERENCED;\nENDSYSTEM TrafficController;\nPROCESS Controller;\n  START;\n    NEXTSTATE Idle;\n  STATE Idle;\n    INPUT Tick;\n    OUTPUT Green;\n    NEXTSTATE Active;\nENDPROCESS Controller;",
  },
  {
    id: "sedml-example-1",
    title: "SEDML Example 1",
    category: "SEDML",
    lang: "sedml",
    description: "SEDML (.sedml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<sedML xmlns="http://sed-ml.org/sed-ml/level1/version4" level="1" version="4">\n  <listOfSimulations>\n    <uniformTimeCourse id="sim1" initialTime="0" outputStartTime="0" outputEndTime="10" numberOfSteps="50">\n      <algorithm kisaoID="KISAO:0000019"/>\n    </uniformTimeCourse>\n  </listOfSimulations>\n  <listOfModels>\n    <model id="mod1" language="urn:sedml:language:sbml" source="bio.xml">\n      <listOfChanges>\n        <changeAttribute target="/sbml:sbml/sbml:model/sbml:listOfParameters/sbml:parameter[@id=\'k\']/@value" newValue="0.5"/>\n      </listOfChanges>\n    </model>\n  </listOfModels>\n  <listOfTasks>\n    <task id="task1" modelReference="mod1" simulationReference="sim1"/>\n  </listOfTasks>\n  <listOfDataGenerators>\n    <dataGenerator id="dg_time">\n      <listOfVariables>\n        <variable id="t" symbol="urn:sedml:symbol:time" taskReference="task1"/>\n      </listOfVariables>\n      <math xmlns="http://www.w3.org/1998/Math/MathML">\n        <ci>t</ci>\n      </math>\n    </dataGenerator>\n  </listOfDataGenerators>\n  <listOfOutputs>\n    <report id="rep1">\n      <listOfDataSets>\n        <dataSet id="ds_t" label="Time" dataReference="dg_time"/>\n      </listOfDataSets>\n    </report>\n  </listOfOutputs>\n</sedML>',
  },
  {
    id: "sedml-example-2",
    title: "SEDML Example 2",
    category: "SEDML",
    lang: "sedml",
    description: "SEDML (.sedml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<sedML xmlns="http://sed-ml.org/sed-ml/level1/version4" level="1" version="4">\n  <listOfSimulations>\n    <uniformTimeCourse id="sim1" initialTime="0" outputStartTime="0" outputEndTime="20" numberOfSteps="100">\n      <algorithm kisaoID="KISAO:0000019"/>\n    </uniformTimeCourse>\n  </listOfSimulations>\n  <listOfModels>\n    <model id="mod1" language="urn:sedml:language:sbml" source="bio.xml">\n      <listOfChanges>\n        <changeAttribute target="/sbml:sbml/sbml:model/sbml:listOfSpecies/sbml:species[@id=\'S\']/@initialConcentration" newValue="50.0"/>\n      </listOfChanges>\n    </model>\n  </listOfModels>\n  <listOfTasks>\n    <task id="task1" modelReference="mod1" simulationReference="sim1"/>\n  </listOfTasks>\n  <listOfDataGenerators>\n    <dataGenerator id="dg_S">\n      <listOfVariables>\n        <variable id="S" target="/sbml:sbml/sbml:model/sbml:listOfSpecies/sbml:species[@id=\'S\']" taskReference="task1"/>\n      </listOfVariables>\n      <math xmlns="http://www.w3.org/1998/Math/MathML">\n        <ci>S</ci>\n      </math>\n    </dataGenerator>\n  </listOfDataGenerators>\n</sedML>',
  },
  {
    id: "segy-example-1",
    title: "SEG-Y EBCDIC Textual Header",
    category: "SEG-Y",
    lang: "segy",
    description: "SEG-Y (.sgy) starter model",
    code: "C 1 CLIENT: MODELSCRIPT GEOPHYSICS   COMPANY: MODELSCRIPT SEISMIC\nC 2 LINE: LINE-2025-01               AREA: OFFSHORE BASIN\nC 3 SURVEY: 2D MARINE REFLECTION     SAMPLE INTERVAL: 2000 US\nC 4 SAMPLES PER TRACE: 1500          DATA FORMAT: IEEE 32-BIT FLOAT\nC 5 TRACE SORT: CDP ENSEMBLE         POLARITY: SEG NORMAL\nC40 END TEXTUAL HEADER",
  },
  {
    id: "segy-example-2",
    title: "SEG-Y Trace Header & Sample Summary",
    category: "SEG-Y",
    lang: "segy",
    description: "SEG-Y (.sgy) starter model",
    code: "C 1 TRACE_SEQ: 1001  FFID: 42  CDP: 210  OFFSET_M: 450\nC 2 INLINE: 100  CROSSLINE: 250  SCALAR_COORD: -100\nC 3 X_COORD: 512340.00  Y_COORD: 4812900.00\nC 4 DT_US: 4000  NS: 1000  FORMAT: 5 (IEEE FLOAT)\nC40 END TEXTUAL HEADER",
  },
  {
    id: "sel-example-1",
    title: "SEL Example 1",
    category: "SEL",
    lang: "sel",
    description: "SEL (.rcf) starter model",
    code: '// ModelScript SEL Test Case\n=>>SHOW SET\n"FID=SEL-411L-R100-V0-Z001001-D20240101"\nRID="SUB_WEST_LINE1"\nTID="SEL-411L FEEDER 1"\nACTIVE_GROUP=1\nNFREQ=60.0\nPHROT=ABC\nCTRH=240\nCTRL=240\nPTR=1200\nPTRN=1200\n\nGROUP 1\n50P1P=15.00\n50P2P=30.00\n51P1P=5.00\n51P1C=U3\n51P1TD=2.50\n50G1P=3.00\n51G1P=1.00\n51G1C=U3\n51G1TD=1.50\nZ1P=2.50\nZ2P=10.00\nZ3P=25.00\nZ1D=0\nZ2D=20\nZ3D=60\n27P=55.0\n59P=130.0\n81U=58.5\n81O=61.5\nTRIP=50P1P OR 51P1 OR Z1P OR SV01\nCLOSE=!51P1 AND 27P AND IN101\nSV01=50G1P AND IN102\nOUT101=TRIP\nOUT102=CLOSE',
  },
  {
    id: "sel-example-2",
    title: "SEL Example 2",
    category: "SEL",
    lang: "sel",
    description: "SEL (.rcf) starter model",
    code: 'RELAY="SEL-411L"\nRID="SUB_SOUTH_L1"\nTID="SEL-411L"\nGROUP 1\n50P1P=12.00\n51P1P=4.00\n51P1TD=1.50\nZ1P=3.00\nZ2P=10.00\nTRIP=50P1P OR 51P1 OR Z1P\nCLOSE=!51P1\nOUT101=TRIP',
  },
  {
    id: "sima-example-1",
    title: "SIMA Example 1",
    category: "SIMA",
    lang: "sima",
    description: "SIMA (.inp) starter model",
    code: "! SIMO / RIFLEX Benchmark: OC4 Semi-Submersible Floating Offshore Wind\nSYS 200.0 1025.0 9.81\nBODY semi_hull OC4_Semi 13444000 13989 0.0 0.0 -13.46 32.0 32.0 34.0 4.5 5.0\nFAIRLEAD fl_1 semi_hull 40.868 0.0 -14.0\nFAIRLEAD fl_2 semi_hull -20.434 35.393 -14.0\nFAIRLEAD fl_3 semi_hull -20.434 -35.393 -14.0\n\nCRS chain_type 0.137 385.5 3200 1.25e9 1.0e5 1.8e7 1.2 2.0\nLINE line_1 catenary fl_1 837.6 0.0 -200.0\nSEGM chain_type 835.5 1.8e7\nLINE line_2 catenary fl_2 -418.8 725.4 -200.0\nSEGM chain_type 835.5 1.8e7\nLINE line_3 catenary fl_3 -418.8 -725.4 -200.0\nSEGM chain_type 835.5 1.8e7\n\nWAVE JONSWAP 8.0 12.5 3.3 0.0\nWIND 20.0 0.0\nCURR 1.2 0.0\nTIME 0.05 3600.0",
  },
  {
    id: "sima-example-2",
    title: "SIMA Example 2",
    category: "SIMA",
    lang: "sima",
    description: "SIMA (.inp) starter model",
    code: ',\n              displacementTons: 10000.0 + rand() * 50000.0,\n            },\n          }),\n        },\n        {\n          ruleName: "SimaMooringToSysmlConnection",\n          sourceLang: "sima",\n          targetLang: "sysml2",\n          perturbTargetProp: "pretensionKn",\n          makeSource: (i, rand) => ({\n            kind: "MooringLine",\n            name:',
  },
  {
    id: "simpack-example-2",
    title: "SIMPACK Example 1",
    category: "SIMPACK",
    lang: "simpack",
    description: "SIMPACK (.spck) starter model",
    code: "# SIMPACK Flexible Body Interface (.fbi) modal data\nHEADER 3 2\n\n# Node definitions: ID X Y Z\nNODE 1 0.0 0.0 0.0\nNODE 2 0.5 0.0 0.0\nNODE 3 1.0 0.0 0.0\n\n# Mode definitions: ModeID Frequency[Hz] GenMass[kg] GenStiffness[N/m] DampingRatio\nMODE 1 15.0 1.2 10659.0 0.03\nMODE 2 94.0 1.0 348630.0 0.03\n\n# Eigenvector mode shapes at nodes: ModeID NodeID PhiX PhiY PhiZ\nSHAPE 1 1 0.0 0.0 0.0\nSHAPE 1 2 0.0 0.0 0.35\nSHAPE 1 3 0.0 0.0 1.0\n\nSHAPE 2 1 0.0 0.0 0.0\nSHAPE 2 2 0.0 0.0 -0.85\nSHAPE 2 3 0.0 0.0 1.0",
  },
  {
    id: "simpack-example-3",
    title: "SIMPACK Example 2",
    category: "SIMPACK",
    lang: "simpack",
    description: "SIMPACK (.spck) starter model",
    code: ',\n              massKg: 500.0 + rand() * 2000.0,\n            },\n          }),\n        },\n        {\n          ruleName: "SimpackJointToSysmlConnection",\n          sourceLang: "simpack",\n          targetLang: "sysml2",\n          makeSource: (i) => ({\n            kind: "KinematicJoint",\n            name:',
  },
  {
    id: "simscript-example-1",
    title: "SIMSCRIPT Example 1",
    category: "SIMSCRIPT",
    lang: "simscript",
    description: "SIMSCRIPT (.sim) starter model",
    code: "'' MODEL: PortHarborBerths\nPREAMBLE\n  TEMPORARY ENTITIES\n    EVERY SHIP HAS A TONNAGE AND BELONGS TO THE HARBOR.QUEUE\n  PERMANENT ENTITIES\n    EVERY PORT OWNS A HARBOR.QUEUE\n  PROCESSES\n    INCLUDE GENERATOR\n    INCLUDE SHIP\n  RESOURCES\n    EVERY BERTH\n  EVENT NOTICES\n    INCLUDE TIDE.SHIFT\n  DEFINE HARBOR.QUEUE AS A FIFO SET\n  DEFINE TOTAL.SHIPS AS AN INTEGER VARIABLE\n  TALLY MEAN.WAIT AS THE MEAN OF WAIT.TIME\n  ACCUMULATE AVG.BUSY.BERTHS AS THE MEAN OF N.X.BERTH\n  ACCUMULATE AVG.QUEUE.LEN AS THE MEAN OF N.Q.BERTH\nEND\n\nMAIN\n  CREATE EVERY BERTH(1)\n  LET U.BERTH = 3\n  ACTIVATE A GENERATOR NOW\n  SCHEDULE A TIDE.SHIFT IN 12.0 HOURS\n  START SIMULATION\nEND\n\nPROCESS GENERATOR\n  ACTIVATE A SHIP NOW\n  ACTIVATE A GENERATOR IN EXPONENTIAL.F(2.0, 1) HOURS\nEND\n\nPROCESS SHIP\n  FILE THIS SHIP IN HARBOR.QUEUE\n  REQUEST 1 BERTH\n  REMOVE FIRST SHIP FROM HARBOR.QUEUE\n  WORK EXPONENTIAL.F(4.0, 2) HOURS\n  RELINQUISH 1 BERTH\n  DESTROY THIS SHIP\nEND\n\nEVENT TIDE.SHIFT\n  PRINT TIDE SHIFTED\nEND",
  },
  {
    id: "simscript-example-2",
    title: "SIMSCRIPT Example 2",
    category: "SIMSCRIPT",
    lang: "simscript",
    description: "SIMSCRIPT (.sim) starter model",
    code: "'' MODEL: PortHarborBerthAllocation\nPREAMBLE\n  TEMPORARY ENTITIES\n    EVERY SHIP BELONGS TO HARBOR.QUEUE\n  PROCESSES\n    INCLUDE ARRIVAL.GEN\n    INCLUDE SHIP\n  RESOURCES\n    EVERY BERTH\n  DEFINE HARBOR.QUEUE AS A FIFO SET\n  ACCUMULATE AVG.BUSY.BERTHS AS THE MEAN OF N.X.BERTH\n  ACCUMULATE AVG.HARBOR.QUEUE AS THE MEAN OF N.Q.BERTH\nEND\n\nMAIN\n  CREATE EVERY BERTH(1)\n  LET U.BERTH = 3\n  ACTIVATE A ARRIVAL.GEN NOW\n  START SIMULATION\nEND\n\nPROCESS ARRIVAL.GEN\n  ACTIVATE A SHIP NOW\n  ACTIVATE A ARRIVAL.GEN IN EXPONENTIAL.F(2.0, 1) HOURS\nEND\n\nPROCESS SHIP\n  FILE THIS SHIP IN HARBOR.QUEUE\n  REQUEST 1 BERTH\n  REMOVE FIRST SHIP FROM HARBOR.QUEUE\n  WORK EXPONENTIAL.F(4.0, 2) HOURS\n  RELINQUISH 1 BERTH\nEND",
  },
  {
    id: "simulink-example-1",
    title: "SIMULINK Example 1",
    category: "SIMULINK",
    lang: "simulink",
    description: "SIMULINK (.slx) starter model",
    code: 'Model {\n  Name "FeedbackLoop"\n  System {\n    Name "FeedbackLoop"\n    Block {\n      BlockType Constant\n      Name "Ref"\n      SID "1"\n      Value 10.0\n    }\n    Block {\n      BlockType Sum\n      Name "Sum1"\n      SID "2"\n      Inputs "+-"\n    }\n    Block {\n      BlockType Gain\n      Name "ControllerGain"\n      SID "3"\n      Gain 2.5\n    }\n    Block {\n      BlockType Integrator\n      Name "Plant"\n      SID "4"\n      InitialCondition 0.0\n    }\n    Block {\n      BlockType Scope\n      Name "Scope1"\n      SID "5"\n    }\n    Line {\n      SrcBlock "Ref"\n      SrcPort 1\n      DstBlock "Sum1"\n      DstPort 1\n    }\n    Line {\n      SrcBlock "Sum1"\n      SrcPort 1\n      DstBlock "ControllerGain"\n      DstPort 1\n    }\n    Line {\n      SrcBlock "ControllerGain"\n      SrcPort 1\n      DstBlock "Plant"\n      DstPort 1\n    }\n    Line {\n      SrcBlock "Plant"\n      SrcPort 1\n      DstBlock "Scope1"\n      DstPort 1\n      Branch {\n        DstBlock "Sum1"\n        DstPort 2\n      }\n    }\n  }\n}',
  },
  {
    id: "simulink-example-2",
    title: "SIMULINK Example 2",
    category: "SIMULINK",
    lang: "simulink",
    description: "SIMULINK (.slx) starter model",
    code: 'Model {\n  Name "DefaultFallbackTest"\n  System {\n    Name "DefaultFallbackTest"\n    Block {\n      BlockType Step\n      Name "StepSrc"\n    }\n    Block {\n      BlockType Gain\n      Name "UnitGain"\n    }\n    Block {\n      BlockType Saturation\n      Name "Sat1"\n    }\n    Block {\n      BlockType Integrator\n      Name "Int1"\n    }\n    Line {\n      SrcBlock "StepSrc"\n      SrcPort 1\n      DstBlock "UnitGain"\n      DstPort 1\n    }\n    Line {\n      SrcBlock "UnitGain"\n      SrcPort 1\n      DstBlock "Sat1"\n      DstPort 1\n    }\n    Line {\n      SrcBlock "Sat1"\n      SrcPort 1\n      DstBlock "Int1"\n      DstPort 1\n    }\n  }\n}',
  },
  {
    id: "sinda-example-1",
    title: "SINDA Example 1",
    category: "SINDA",
    lang: "sinda",
    description: "SINDA (.sin) starter model",
    code: 'C  Spacecraft Thermal Panel Model\n$  Generated for SINDA parser verification\nHEADER OPTIONS DATA\n  TITLE = "Spacecraft Radiator Panel"\n  ABSZRO = 0.0\n  SIGMA = 5.670374419D-8\nHEADER NODE DATA, PANEL\n  1, 300.0, 500.0   $ diffusion node\n  2, 295.0, 0.0     $ arithmetic node\n  0, 290.0, 0.0     $ explicit zero arithmetic node\n  -100, 4.0, 0.0    $ deep space boundary node\nHEADER CONDUCTOR DATA, PANEL\n  10, 1, 2, 2.5     $ linear conduction W/K\n  -20, 2, 100, 0.85 $ radiation conductor (eps*A*F)\nHEADER SOURCE DATA, PANEL\n  1, 120.0          $ internal avionics dissipation (W)\nHEADER CONSTANTS DATA\n  TIMEO = 0.0, TIMEND = 1000.0, DTIMEI = 1.0\n  DRLXCA = 1.0E-6, NLOOP = 100\nHEADER ARRAY DATA\n  101, 0.0, 100.0, 200.0\n       300.0, 400.0\nHEADER EXECUTION\n  CALL STDSTL\n  CALL CRANKN\nHEADER VARIABLES 1\n  Q1 = 120.0\nHEADER VARIABLES 2\n  TAVG = 300.0\nHEADER OUTPUT CALLS\n  CALL TPRINT\nEND OF DATA',
  },
  {
    id: "sinda-example-2",
    title: "SINDA Example 2",
    category: "SINDA",
    lang: "sinda",
    description: "SINDA (.sin) starter model",
    code: "HEADER NODE DATA\n  1, BADTEMP, 10.0\nEND OF DATA",
  },
  {
    id: "slam-example-1",
    title: "SLAM II Example 1",
    category: "SLAM II",
    lang: "slam",
    description: "SLAM II (.slam) starter model",
    code: "; Pritsker Tanker-Refinery Combined Discrete-Continuous Model\nGEN, PRITSKER, TANKER_REFINERY, 1/1/1979, 1;\nLIMITS, 4, 3, 100;\nCONTINUOUS, 2, 1, 0.01, 0.1, 0.1;\nINTLC, SS(1)=0.0, SS(2)=150.0, XX(1)=1.0, XX(2)=1.0;\nINITIALIZE, 0.0, 20.0;\n\n; Continuous tank & refinery equations\nDD(1) = 300.0 * XX(1) - 150.0 * XX(2);\nDD(2) = 150.0 * XX(2) - 100.0;\nSS(3) = SS(1) + SS(2);\n\nNETWORK;\n  RESOURCE/BERTH(1), 1;\n  GATE/PORT, OPEN, 2;\n  CREATE, EXPON(5.0), 0.0, 1, 10, 1; arrive every ~5 days\n  ARR   AWAIT(1), BERTH/1, , 1;\n        ASSIGN, XX(1)=1.0, 1;\n        ACTIVITY/1, 2.0, 1.0, DONE;\n  DONE  FREE, BERTH/1, 1;\n        CLOSE, PORT, 1;\n        OPEN, PORT, 1;\n        COLCT, INT(1), TIME IN SYSTEM, 1;\n        TERMINATE, 10;\n  DET1  DETECT, SS(1), XP, 150.0, 0.01, 1;\n        ASSIGN, XX(1)=0.0, 1;\n        TERMINATE;\nENDNETWORK;\nFIN;",
  },
  {
    id: "slam-example-2",
    title: "SLAM II Example 2",
    category: "SLAM II",
    lang: "slam",
    description: "SLAM II (.slam) starter model",
    code: "GEN, ANALYST, MM1_QUEUE, 1/1/1979, 1;\nNETWORK;\n  CREATE, EXPON(1.0), 0.0, 1;\n  Q1 QUEUE(1), 0, 50;\n     ACTIVITY/1, EXPON(0.6);\n     COLCT, INT(1), SYS_TIME;\n     TERMINATE;\nENDNETWORK;\nFIN;",
  },
  {
    id: "smiles-example-1",
    title: "SMILES Example 1",
    category: "SMILES",
    lang: "smiles",
    description: "SMILES (.smi) starter model",
    code: "CCO ethanol\nc1ccccc1 benzene\nCC(=O)Oc1ccccc1C(=O)O aspirin",
  },
  {
    id: "smiles-example-2",
    title: "SMILES Example 2",
    category: "SMILES",
    lang: "smiles",
    description: "SMILES (.smi) starter model",
    code: "CCO ethanol\nc1ccccc1 benzene\nCC(=O)Oc1ccccc1C(=O)O aspirin",
  },
  {
    id: "sparql-example-1",
    title: "SPARQL Example 1",
    category: "SPARQL",
    lang: "sparql",
    description: "SPARQL (.rq) starter model",
    code: '},\n    object: { termType: "Literal", value: "A" },\n  },\n  {\n    subject: { termType: "NamedNode", value:',
  },
  {
    id: "sparql-example-2",
    title: "SPARQL Example 2",
    category: "SPARQL",
    lang: "sparql",
    description: "SPARQL (.rq) starter model",
    code: '},\n    predicate: { termType: "NamedNode", value:',
  },
  {
    id: "spice-example-2",
    title: "SPICE Example 1",
    category: "SPICE",
    lang: "spice",
    description: "SPICE (.cir) starter model",
    code: "* RC Low-Pass Filter with OpAmp Subcircuit\n.PARAM R_val=1k C_val={100n} V_in=5\n\n* Top-level sources and components\nV1 in 0 DC {V_in} AC 1 PULSE(0 5 0 1u 1u 10u 20u)\nR1 in n1 {R_val}\nC1 n1 0 {C_val}\nD1 n1 0 D1N4148\n\n* Active devices\nQ1 col base emit 0 2N2222\nM1 vd vg vs 0 NMOS_MODEL L=1u W=10u\n\n* Subcircuit call\nX1 n1 out OPAMP_BUFFER\n\n* Models\n.MODEL D1N4148 D (IS=2.52n RS=0.568 N=1.752)\n.MODEL 2N2222 NPN (IS=1e-14 BF=200 VAF=100)\n.MODEL NMOS_MODEL NMOS (VTO=0.7 KP=1e-4)\n\n* Subcircuit definition\n.SUBCKT OPAMP_BUFFER in_pin out_pin\n  E1 out_pin 0 in_pin 0 1.0\n  R_load out_pin 0 10k\n.ENDS OPAMP_BUFFER\n\n* Directives\n.TRAN 0.1u 50u\n.AC DEC 10 10 100k\n.GLOBAL vdd vss\n.END",
  },
  {
    id: "spice-example-3",
    title: "SPICE Example 2",
    category: "SPICE",
    lang: "spice",
    description: "SPICE (.cir) starter model",
    code: "* Comment header\nR1 in out\n+ 1k ; inline comment\nC1 out 0 10n $ another comment\n// C++ style comment\n.TRAN\n+ 1u\n+ 10u\n.END",
  },
  {
    id: "srec-example-1",
    title: "Motorola S19 16-bit Address Firmware",
    category: "Motorola SREC",
    lang: "srec",
    description: "Motorola SREC (.srec) starter model",
    code: "S00B00006D73782E737265637A\nS1130000204E7565766F204D5358204669726D7733\nS113001061726520496D6167652076312E30000081\nS9030000FC",
  },
  {
    id: "srec-example-2",
    title: "Motorola S28 24-bit Address Flash Record",
    category: "Motorola SREC",
    lang: "srec",
    description: "Motorola SREC (.srec) starter model",
    code: "S0080000415050323462\nS21401000000100020D1000008D9000008DB000008A5\nS214010010DD000008DF000008E10000080000000032\nS804010000FA",
  },
  {
    id: "ssp-example-1",
    title: "SSP Example 1",
    category: "SSP",
    lang: "ssp",
    description: "SSP (.ssp) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<ssv:ParameterSet xmlns:ssv="http://ssp-standard.org/SSP1/SystemStructureParameterValues"\n                  version="1.0"\n                  name="DefaultParams">\n  <ssv:Parameters>\n    <ssv:Parameter name="maxTorque">\n      <ssv:Real value="350.0" />\n    </ssv:Parameter>\n    <ssv:Parameter name="enableRegen">\n      <ssv:Boolean value="true" />\n    </ssv:Parameter>\n    <ssv:Parameter name="gearCount">\n      <ssv:Integer value="2" />\n    </ssv:Parameter>\n  </ssv:Parameters>\n</ssv:ParameterSet>',
  },
  {
    id: "ssp-example-2",
    title: "SSP Example 2",
    category: "SSP",
    lang: "ssp",
    description: "SSP (.ssp) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" version="1.0" name="ThermalLoop">\n  <ssd:System name="Root">\n    <ssd:Elements>\n      <ssd:Component name="Heater" type="application/x-fmu-sharedlibrary" source="Heater.fmu" />\n      <ssd:Component name="Sensor" type="application/x-fmu-sharedlibrary" source="Sensor.fmu" />\n    </ssd:Elements>\n  </ssd:System>\n</ssd:SystemStructureDescription>',
  },
  {
    id: "step-example-2",
    title: "STEP Example 1",
    category: "STEP",
    lang: "step",
    description: "STEP (.step) starter model",
    code: "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('B-Rep Plate With Hole'), '2;1');\nFILE_NAME('plate.step', '2026-10-30', ('ModelScript'), ('ModelScript'), '', '', '');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n#1 = CARTESIAN_POINT('Origin', (0.0, 0.0, 0.0));\n#2 = DIRECTION('Z', (0.0, 0.0, 1.0));\n#3 = DIRECTION('X', (1.0, 0.0, 0.0));\n#4 = AXIS2_PLACEMENT_3D('PlaneFrame', #1, #2, #3);\n#5 = PLANE('TopPlane', #4);\n\n/* Outer square vertices (10x10) */\n#10 = CARTESIAN_POINT('P0', (0.0, 0.0, 0.0));\n#11 = CARTESIAN_POINT('P1', (10.0, 0.0, 0.0));\n#12 = CARTESIAN_POINT('P2', (10.0, 10.0, 0.0));\n#13 = CARTESIAN_POINT('P3', (0.0, 10.0, 0.0));\n#20 = VERTEX_POINT('V0', #10);\n#21 = VERTEX_POINT('V1', #11);\n#22 = VERTEX_POINT('V2', #12);\n#23 = VERTEX_POINT('V3', #13);\n\n#30 = LINE('L0', #10, #3);\n#31 = EDGE_CURVE('E0', #20, #21, #30, .T.);\n#32 = EDGE_CURVE('E1', #21, #22, #30, .T.);\n#33 = EDGE_CURVE('E2', #22, #23, #30, .T.);\n#34 = EDGE_CURVE('E3', #23, #20, #30, .T.);\n\n#40 = ORIENTED_EDGE('OE0', *, *, #31, .T.);\n#41 = ORIENTED_EDGE('OE1', *, *, #32, .T.);\n#42 = ORIENTED_EDGE('OE2', *, *, #33, .T.);\n#43 = ORIENTED_EDGE('OE3', *, *, #34, .T.);\n#44 = EDGE_LOOP('OuterLoop', (#40, #41, #42, #43));\n#45 = FACE_OUTER_BOUND('OuterBound', #44, .T.);\n\n/* Inner square hole (3..7 x 3..7) */\n#50 = CARTESIAN_POINT('H0', (3.0, 3.0, 0.0));\n#51 = CARTESIAN_POINT('H1', (7.0, 3.0, 0.0));\n#52 = CARTESIAN_POINT('H2', (7.0, 7.0, 0.0));\n#53 = CARTESIAN_POINT('H3', (3.0, 7.0, 0.0));\n#54 = POLY_LOOP('InnerLoop', (#50, #51, #52, #53));\n#55 = FACE_BOUND('InnerBound', #54, .T.);\n\n#60 = ADVANCED_FACE('TopFaceWithHole', (#45, #55), #5, .T.);\n#70 = CLOSED_SHELL('MainShell', (#60));\n#80 = MANIFOLD_SOLID_BREP('PerforatedPlate', #70);\nENDSEC;\nEND-ISO-10303-21;",
  },
  {
    id: "step-example-3",
    title: "STEP Example 2",
    category: "STEP",
    lang: "step",
    description: "STEP (.step) starter model",
    code: "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('Curved Surfaces'), '2;1');\nFILE_NAME('curved.step', '2026-10-30', ('ModelScript'), ('ModelScript'), '', '', '');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n#1 = CARTESIAN_POINT('Origin', (0.0, 0.0, 0.0));\n#2 = DIRECTION('Z', (0.0, 0.0, 1.0));\n#3 = DIRECTION('X', (1.0, 0.0, 0.0));\n#4 = AXIS2_PLACEMENT_3D('Axis', #1, #2, #3);\n\n#10 = CYLINDRICAL_SURFACE('CylSurf', #4, 5.0);\n#11 = SPHERICAL_SURFACE('SphSurf', #4, 5.0);\n#12 = TOROIDAL_SURFACE('TorSurf', #4, 10.0, 2.0);\n\n#20 = CARTESIAN_POINT('C0', (5.0, 0.0, 0.0));\n#21 = CARTESIAN_POINT('C1', (5.0, 0.0, 12.0));\n#22 = VERTEX_POINT('VC0', #20);\n#23 = VERTEX_POINT('VC1', #21);\n#24 = CIRCLE('BaseCircle', #4, 5.0);\n#25 = EDGE_CURVE('EC0', #22, #22, #24, .T.);\n#26 = EDGE_CURVE('EC1', #23, #23, #24, .T.);\n#27 = ORIENTED_EDGE('OEC0', *, *, #25, .T.);\n#28 = ORIENTED_EDGE('OEC1', *, *, #26, .T.);\n#29 = EDGE_LOOP('CylLoop', (#27, #28));\n#30 = FACE_OUTER_BOUND('CylBound', #29, .T.);\n\n#40 = ADVANCED_FACE('CylFace', (#30), #10, .T.);\n#41 = ADVANCED_FACE('SphFace', (#30), #11, .T.);\n#42 = ADVANCED_FACE('TorFace', (#30), #12, .T.);\n#50 = CLOSED_SHELL('CurvedShell', (#40, #41, #42));\n#60 = MANIFOLD_SOLID_BREP('CurvedSolid', #50);\nENDSEC;\nEND-ISO-10303-21;",
  },
  {
    id: "step-nc-example-1",
    title: "STEP-NC AP238 3-Axis Pocket Workingsteps",
    category: "STEP",
    lang: "step",
    description:
      "ISO 10303-238 / ISO 14649 STEP-NC milling workingsteps with stock block, endmill, and pocket trajectory",
    code: "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('STEP-NC AP238 Sensor Pocket Milling'), '2;1');\nFILE_NAME('sensor_pocket.stpnc', '2026-12-09', ('ModelScript'), ('ModelScript'), '', '', '');\nFILE_SCHEMA(('AP238_DIS_INTEGRATED_CNC_SCHEMA'));\nENDSEC;\nDATA;\n#10 = MILLING_CUTTING_TOOL('EM12_ROUGH', $, 12.0);\n#20 = CARTESIAN_POINT('StockOrigin', (-60.0, -40.0, 0.0));\n#21 = AXIS2_PLACEMENT_3D('StockFrame', #20, $, $);\n#30 = BLOCK('AL6061_STOCK', #21, 120.0, 80.0, 22.0);\n#40 = CARTESIAN_POINT('P0', (-38.0, -20.0, -6.0));\n#41 = CARTESIAN_POINT('P1', (38.0, -20.0, -6.0));\n#42 = CARTESIAN_POINT('P2', (38.0, 20.0, -6.0));\n#43 = CARTESIAN_POINT('P3', (-38.0, 20.0, -6.0));\n#44 = CARTESIAN_POINT('P4', (-38.0, -20.0, -6.0));\n#45 = CARTESIAN_POINT('P5', (-24.0, -10.0, -6.0));\n#46 = CARTESIAN_POINT('P6', (24.0, -10.0, -6.0));\n#47 = CARTESIAN_POINT('P7', (24.0, 10.0, -6.0));\n#48 = CARTESIAN_POINT('P8', (-24.0, 10.0, -6.0));\n#49 = CARTESIAN_POINT('P9', (-24.0, -10.0, -6.0));\n#50 = POLYLINE('PocketPass1', (#40, #41, #42, #43, #44, #45, #46, #47, #48, #49));\n#60 = MACHINING_WORKINGSTEP('WS_Rough_Pocket', $, $, #50, #10);\nENDSEC;\nEND-ISO-10303-21;",
  },
  {
    id: "stl-example-1",
    title: "Unit Tetrahedron ASCII STL",
    category: "STL",
    lang: "stl",
    description: "STL (.stl) starter model",
    code: "solid tetrahedron\n  facet normal 0.0 0.0 -1.0\n    outer loop\n      vertex 0.0 0.0 0.0\n      vertex 1.0 0.0 0.0\n      vertex 0.0 1.0 0.0\n    endloop\n  endfacet\n  facet normal 0.577 0.577 0.577\n    outer loop\n      vertex 1.0 0.0 0.0\n      vertex 0.0 1.0 0.0\n      vertex 0.0 0.0 1.0\n    endloop\n  endfacet\nendsolid tetrahedron",
  },
  {
    id: "stl-example-2",
    title: "Right Triangular Prism ASCII STL",
    category: "STL",
    lang: "stl",
    description: "STL (.stl) starter model",
    code: "solid prism\n  facet normal 0.0 -1.0 0.0\n    outer loop\n      vertex 0.0 0.0 0.0\n      vertex 10.0 0.0 0.0\n      vertex 10.0 0.0 5.0\n    endloop\n  endfacet\n  facet normal 0.0 0.0 1.0\n    outer loop\n      vertex 0.0 0.0 5.0\n      vertex 10.0 0.0 5.0\n      vertex 0.0 10.0 5.0\n    endloop\n  endfacet\nendsolid prism",
  },
  {
    id: "swmm-example-1",
    title: "SWMM Example 1",
    category: "SWMM",
    lang: "swmm",
    description: "SWMM (.swmm) starter model",
    code: "CREATE TABLE hw_node (node_id TEXT PRIMARY KEY, chamber_floor REAL, ground_level REAL, node_type TEXT);\n        INSERT INTO hw_node VALUES ('Node_A', 15.0, 18.0, 'MANHOLE'), ('Node_Outfall', 10.0, 12.0, 'OUTFALL');\n\n        CREATE TABLE hw_conduit (conduit_id TEXT PRIMARY KEY, us_node_id TEXT, ds_node_id TEXT, length REAL, conduit_width REAL, roughness REAL);\n        INSERT INTO hw_conduit VALUES ('Trunk_1', 'Node_A', 'Node_Outfall', 200.0, 0.9, 0.012);",
  },
  {
    id: "swmm-example-2",
    title: "SWMM Example 2",
    category: "SWMM",
    lang: "swmm",
    description: "SWMM (.swmm) starter model",
    code: "ncols         5\nnrows         5\nxllcorner     600000.0\nyllcorner     4500000.0\ncellsize      20.0\nNODATA_value  -9999\n150.0 148.0 146.0 144.0 142.0\n140.0 138.0 136.0 134.0 132.0\n130.0 128.0 126.0 124.0 122.0\n120.0 118.0 116.0 114.0 112.0\n110.0 108.0 106.0 104.0 102.0",
  },
  {
    id: "three-mf-example-1",
    title: "THREE-MF Example 1",
    category: "THREE-MF",
    lang: "three-mf",
    description: "THREE-MF (.3mf) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:medical="http://schemas.modelscript.org/3mf/medical/2026/01">\n  <metadata name="Title">Patient_Mandible_Osteotomy_Guide</metadata>\n  <metadata name="Designer">Dr. CranioMaxillo</metadata>\n  <resources>\n    <basematerials id="10">\n      <base name="Surgical Guide Resin" displaycolor="#E5C158"/>\n      <base name="Ti-6Al-4V" displaycolor="#C0C0C0"/>\n    </basematerials>\n    <object id="1" name="MandibleCuttingGuide" type="model" pid="10" pindex="0" wallThickness="2.2">\n      <mesh>\n        <vertices>\n          <vertex x="0" y="0" z="0"/>\n          <vertex x="10" y="0" z="0"/>\n          <vertex x="0" y="10" z="0"/>\n          <vertex x="0" y="0" z="10"/>\n        </vertices>\n        <triangles>\n          <triangle v1="0" v2="2" v3="1"/>\n          <triangle v1="0" v2="1" v3="3"/>\n          <triangle v1="0" v2="3" v3="2"/>\n          <triangle v1="1" v2="2" v3="3"/>\n        </triangles>\n      </mesh>\n      <medical:SurgicalGuide patientId="PT-2026-09" anatomicalSite="LeftMandible" wallThickness="2.2" material="Surgical Guide Resin" sterilization="Autoclave">\n        <medical:OsteotomyPlane id="ProximalCut" origin="2 2 5" normal="1 0 0" slotWidth="1.2"/>\n        <medical:DrillSleeve id="KWireSleeve1" entry="3 3 5" axis="0 0 1" innerDiameter="2.0" outerDiameter="4.4" wallThickness="1.2" length="10.0"/>\n      </medical:SurgicalGuide>\n    </object>\n  </resources>\n  <build>\n    <item objectid="1" transform="1 0 0 0 1 0 0 0 1 15 20 0" partnumber="GUIDE-MAND-01"/>\n  </build>\n</model>',
  },
  {
    id: "three-mf-example-2",
    title: "THREE-MF Example 2",
    category: "THREE-MF",
    lang: "three-mf",
    description: "THREE-MF (.3mf) starter model",
    code: '<model unit="millimeter">\n      <resources>\n        <object id="1" name="CranialImplant" type="model" material="PEEK" wallThickness="2.0">\n          <mesh>\n            <vertices>\n              <vertex x="0" y="0" z="0"/>\n              <vertex x="10" y="0" z="0"/>\n              <vertex x="0" y="10" z="0"/>\n              <vertex x="0" y="0" z="10"/>\n            </vertices>\n            <triangles>\n              <triangle v1="0" v2="2" v3="1"/>\n              <triangle v1="0" v2="1" v3="3"/>\n              <triangle v1="0" v2="3" v3="2"/>\n              <triangle v1="1" v2="2" v3="3"/>\n            </triangles>\n          </mesh>\n          <medical:SurgicalGuide patientId="PT-01" wallThickness="2.0" material="PEEK">\n            <medical:OsteotomyPlane id="CutA" origin="0 0 5" normal="0 0 1"/>\n            <medical:DrillSleeve id="SleeveA" entry="2 2 5" axis="0 0 1" innerDiameter="2.0" outerDiameter="4.0" wallThickness="1.0"/>\n          </medical:SurgicalGuide>\n        </object>\n      </resources>\n      <build>\n        <item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n      </build>\n    </model>',
  },
  {
    id: "topas-example-1",
    title: "TOPAS Example 1",
    category: "TOPAS",
    lang: "topas",
    description: "TOPAS (.topas) starter model",
    code: '# TOPAS Proton Therapy Water Phantom Setup\nincludeFile = NozzleBase.topas\n\ns:Ge/WaterPhantom/Type = "TsBox"\ns:Ge/WaterPhantom/Parent = "World"\ns:Ge/WaterPhantom/Material = "G4_WATER"\nd:Ge/WaterPhantom/HLX = 15.0 cm\nd:Ge/WaterPhantom/HLY = 15.0 cm\nd:Ge/WaterPhantom/HLZ = 20.0 cm\nd:Ge/WaterPhantom/TransZ = 200.0 mm\nchange d:Ge/WaterPhantom/TransZ = 210.0 mm\n\ns:Ge/TargetInsert/Type = "TsCylinder"\ns:Ge/TargetInsert/Parent = "WaterPhantom"\ns:Ge/TargetInsert/Material = "G4_BONE_COMPACT_ICRU"\nd:Ge/TargetInsert/RMin = 0.0 mm\nd:Ge/TargetInsert/RMax = 25.0 mm\nd:Ge/TargetInsert/HL = 30.0 mm\n\ns:So/ProtonBeam/Type = "Beam"\ns:So/ProtonBeam/Component = "BeamPosition"\ns:So/ProtonBeam/BeamParticle = "proton"\nd:So/ProtonBeam/BeamEnergy = 150.0 MeV\nu:So/ProtonBeam/BeamEnergySpread = 0.75\ni:So/ProtonBeam/NumberOfHistoriesInRun = 25000\n\ns:Sc/BraggScorer/Quantity = "DoseToWater"\ns:Sc/BraggScorer/Component = "WaterPhantom"\nb:Sc/BraggScorer/OutputToConsole = "True"\ndv:Ge/RidgeFilter/ZPoints = 3 10.0 20.0 30.0 mm\nsv:Ma/CustomBone/Components = 2 "Hydrogen" "Calcium"\nuv:Ma/CustomBone/Fractions = 2 0.15 0.85\nd:Ma/CustomBone/Density = 1.85 g/cm3',
  },
  {
    id: "topas-example-2",
    title: "TOPAS Example 2",
    category: "TOPAS",
    lang: "topas",
    description: "TOPAS (.topas) starter model",
    code: "# GATE Hadrontherapy Macro\n/gate/world/daughters/name WaterBox\n/gate/world/daughters/insert box\n/gate/WaterBox/setMaterial G4_WATER\n/gate/WaterBox/geometry/setXLength 30. cm\n/gate/WaterBox/geometry/setYLength 30. cm\n/gate/WaterBox/geometry/setZLength 40. cm\n/gate/WaterBox/placement/setTranslation 0. 0. 200. mm\n\n/gate/source/addSource CarbonBeam gps\n/gate/source/CarbonBeam/gps/particle carbon\n/gate/source/CarbonBeam/gps/ene/mono 250. MeV\n/gate/source/CarbonBeam/gps/ene/sigma 0.5 MeV\n\n/gate/actor/addActor DoseActor DepthDoseActor\n/gate/actor/DepthDoseActor/attachTo WaterBox",
  },
  {
    id: "touchstone-example-1",
    title: "TOUCHSTONE Example 1",
    category: "TOUCHSTONE",
    lang: "touchstone",
    description: "TOUCHSTONE (.touchstone) starter model",
    code: "[Version] 2.0\n[Number of Ports] 2\n# GHz S DB R 50\n1.0 -20.0 45.0 -1.0 -90.0 -1.0 -90.0 -20.0 45.0",
  },
  {
    id: "touchstone-example-2",
    title: "TOUCHSTONE Example 2",
    category: "TOUCHSTONE",
    lang: "touchstone",
    description: "TOUCHSTONE (.touchstone) starter model",
    code: "# GHz S MA R 50\n1.0 0.1 0.0  4.5 180.0  0.01 0.0  0.15 0.0",
  },
  {
    id: "tough-example-1",
    title: "TOUGH Example 1",
    category: "TOUGH",
    lang: "tough",
    description: "TOUGH (.tough) starter model",
    code: "Geothermal Reservoir 2-Element Benchmark\nROCKS\nBASLT    2700.0      0.10 5.0E-14 5.0E-14 1.0E-14       2.8    1050.0\nELEME\nA1  1BASLT 1.0E+05\nA1  2BASLT 1.0E+05\nCONNE\nA1  1A1  2 50.0 50.0 1.0E+03       0.0\nGENER\nA1  1WELL1MASS      -20.0    1.5E+06\nINCON\nA1  1        1.2E+07       260.0\nA1  2        1.2E+07       260.0\nENDCY",
  },
  {
    id: "tough-example-2",
    title: "TOUGH Example 2",
    category: "TOUGH",
    lang: "tough",
    description: "TOUGH (.tough) starter model",
    code: "TOUGH DAE Lowering Test\nROCKS\nSAND1    2500.0      0.20 1.0E-12 1.0E-12 1.0E-12       2.0    1000.0\nELEME\nB1   SAND1 1.0E+04\nB2   SAND1 1.0E+04\nCONNE\nB1   B2    50.0 50.0 1.0E+03       0.0\nGENER\nB1   WELL1 MASS      -10.0    1.0E+06\nINCON\nB1           1.0E+07       200.0\nB2           0.9E+07       200.0",
  },
  {
    id: "trasys-example-1",
    title: "TRASYS Example 1",
    category: "TRASYS",
    lang: "trasys",
    description: "TRASYS (.tra) starter model",
    code: "C Classic NASA TRASYS Thermal Radiation Deck\nHEADER OPTIONS DATA\n  TITLE = Spacecraft Radiator Panel Test\n  MODEL = LEO_TEST_SAT\n  UNITS = SI\n  RAYS = 5000 $ Monte Carlo ray count\n\nHEADER SURFACE DATA\nC Primary radiator rectangle with White Paint Z-93\n  S RAD1 RECTANGLE W=2.0 H=1.5 NODE=101 PROP=WHITE_PAINT_Z93 ACTIVE=TOP SHADE=YES\n    TX=0.0 TY=0.0 TZ=0.5 ROTX=0 ROTY=0 ROTZ=90\nC Circular baffle disk\n  S BAF1 DISK R=0.8 NODE=102 PROP=0.96, 0.90 ACTIVE=BOTH SHADE=YES TZ=1.5\nC Cylindrical bus\n  BUS1 CYLINDER R=0.6 L=1.8 NODE=103 PROP=SILVER_TEFLON ACTIVE=TOP SHADE=YES\nC Conical adapter\n  ADAPT1 CONE R1=0.6 R2=0.3 L=0.5 NODE=104 PROP=0.25, 0.03 ACTIVE=TOP\nC Spherical sensor head\n  SPH1 SPHERE R=0.25 NODE=105 PROP=BLACK_PAINT ACTIVE=TOP TZ=2.2\nC Paraboloid high-gain antenna\n  HGA1 PARABOLOID R=1.2 F=0.6 NODE=106 PROP=0.20, 0.80 ACTIVE=TOP TX=2.0\nC Triangular solar baffle polygon\n  POLY1 POLYGON (0, 0, 0) (1, 0, 0) (0.5, 1, 0) NODE=107 PROP=GOLD_KAPTON ACTIVE=TOP\n\nHEADER ORBIT DATA\n  PLANET = EARTH\n  ALTITUDE = 400.0 $ ISS-like LEO altitude (km)\n  BETA = 23.5\n  SOLAR = 1361.0\n  ALBEDO = 0.30\n  PLANETIR = 237.0\n\nHEADER OPERATIONS DATA\n  FFCAL\n  CALL RKCAL(EPS=0.001)\n  QCAL\n\nEND OF DATA",
  },
  {
    id: "trasys-example-2",
    title: "TRASYS Example 2",
    category: "TRASYS",
    lang: "trasys",
    description: "TRASYS (.tra) starter model",
    code: "C Full line Fortran comment\nc Lowercase comment\nHEADER SURFACE DATA $ inline comment\n  S P1 SPHERE R=1.0 NODE=1 PROP=0.5, 0.5 $ another comment\nEND OF DATA",
  },
  {
    id: "trnsys-example-1",
    title: "TRNSYS Example 1",
    category: "TRNSYS",
    lang: "trnsys",
    description: "TRNSYS (.dck) starter model",
    code: '* TRNSYS Solar Domestic Hot Water System\nVERSION 18\nCONSTANTS 3\n  START = 0\n  STOP = 24\n  STEP = 0.25\n\nSIMULATION START STOP STEP ! 24-hour transient run\nTOLERANCES 0.001 0.001\nLIMITS 30 30 30\nDFQ 1\nWIDTH 80\nNOLIST\nMAP\n\nEQUATIONS 2\n  AREA_COL = 4.0\n  FLOW_COL = AREA_COL * 50.0\n\nUNIT 1 TYPE 15 Weather\nPARAMETERS 5\n  20.0 5.0 2880.0 6.0 18.0\n\nUNIT 2 TYPE 1 Collector\nPARAMETERS 5\n  AREA_COL 4.19 0.75 15.0 0.0\nINPUTS 4\n  3,1  0,0  1,1  1,2\n  20.0 FLOW_COL 20.0 0.0\n\nUNIT 3 TYPE 4 StorageTank\nPARAMETERS 6\n  0.30 4.19 1000.0 1.5 1.5 3\nINPUTS 5\n  2,1  2,2  0,0  0,0  1,1\n  20.0 0.0 15.0 0.0 20.0\nDERIVATIVES 3\n  20.0 20.0 20.0\n\nUNIT 4 TYPE 25 Printer\nPARAMETERS 4\n  1.0 0.0 24.0 30\nINPUTS 2\n  2,1  3,6\n  0.0 0.0\n\nASSIGN "solar_dhw.out" 30\nEND',
  },
  {
    id: "trnsys-example-2",
    title: "TRNSYS Example 2",
    category: "TRNSYS",
    lang: "trnsys",
    description: "TRNSYS (.dck) starter model",
    code: "SIMULATION 0 24\nUNIT BAD HEADER\nEND",
  },
  {
    id: "urdf-example-1",
    title: "URDF Example 1",
    category: "URDF",
    lang: "urdf",
    description: "URDF (.urdf) starter model",
    code: '<?xml version="1.0"?>\n<robot name="planar_2r">\n  <link name="base_link">\n    <inertial>\n      <mass value="5.0"/>\n      <origin xyz="0 0 0.1" rpy="0 0 0"/>\n      <inertia ixx="0.05" ixy="0" ixz="0" iyy="0.05" iyz="0" izz="0.08"/>\n    </inertial>\n    <visual>\n      <geometry>\n        <cylinder length="0.2" radius="0.1"/>\n      </geometry>\n    </visual>\n  </link>\n\n  <link name="link_1">\n    <inertial>\n      <mass value="2.5"/>\n      <origin xyz="0.25 0 0" rpy="0 0 0"/>\n      <inertia ixx="0.01" ixy="0" ixz="0" iyy="0.05" iyz="0" izz="0.05"/>\n    </inertial>\n    <visual>\n      <geometry>\n        <box size="0.5 0.08 0.08"/>\n      </geometry>\n    </visual>\n  </link>\n\n  <link name="link_2">\n    <inertial>\n      <mass value="1.5"/>\n      <origin xyz="0.2 0 0" rpy="0 0 0"/>\n      <inertia ixx="0.005" ixy="0" ixz="0" iyy="0.03" iyz="0" izz="0.03"/>\n    </inertial>\n  </link>\n\n  <joint name="joint_1" type="revolute">\n    <parent link="base_link"/>\n    <child link="link_1"/>\n    <origin xyz="0 0 0.2" rpy="0 0 0"/>\n    <axis xyz="0 0 1"/>\n    <limit lower="-3.14159" upper="3.14159" effort="50.0" velocity="2.0"/>\n    <dynamics damping="0.1" friction="0.05"/>\n  </joint>\n\n  <joint name="joint_2" type="revolute">\n    <parent link="link_1"/>\n    <child link="link_2"/>\n    <origin xyz="0.5 0 0" rpy="0 0 0"/>\n    <axis xyz="0 0 1"/>\n    <limit lower="-2.5" upper="2.5" effort="30.0" velocity="3.0"/>\n    <dynamics damping="0.05" friction="0.02"/>\n  </joint>\n</robot>',
  },
  {
    id: "urdf-example-2",
    title: "URDF Example 2",
    category: "URDF",
    lang: "urdf",
    description: "URDF (.urdf) starter model",
    code: '<?xml version="1.0"?>\n<robot name="arm">\n  <link name="base"/>\n  <link name="link1"/>\n  <joint name="j1" type="revolute">\n    <parent link="base"/>\n    <child link="link1"/>\n    <origin xyz="0 0 0.5"/>\n    <axis xyz="0 0 1"/>\n  </joint>\n</robot>',
  },
  {
    id: "usd-example-1",
    title: "USD Example 1",
    category: "USD",
    lang: "usd",
    description: "USD (.usd) starter model",
    code: '#usda 1.0\n(\n    defaultPrim = "World"\n    metersPerUnit = 1.0\n    upAxis = "Z"\n)\n\ndef Xform "World"\n{\n    def Mesh "Quad"\n    {\n        float3[] points = [(-0.5, -0.5, 0.0), (0.5, -0.5, 0.0), (0.5, 0.5, 0.0), (-0.5, 0.5, 0.0)]\n        int[] faceVertexCounts = [4]\n        int[] faceVertexIndices = [0, 1, 2, 3]\n        color3f[] primvars:displayColor = [(0.2, 0.6, 1.0)]\n    }\n\n    def Xform "Moved"\n    {\n        double3 xformOp:translate = (1.0, 2.0, 3.0)\n        uniform token[] xformOpOrder = ["xformOp:translate"]\n\n        def Cube "Box"\n        {\n            double size = 2.0\n            color3f[] primvars:displayColor = [(0.9, 0.3, 0.1)]\n        }\n\n        def Sphere "Ball"\n        {\n            double radius = 0.5\n        }\n\n        def Cylinder "Post"\n        {\n            double radius = 0.25\n            double height = 1.5\n            uniform token axis = "Z"\n        }\n\n        def Cone "Tip"\n        {\n            double radius = 0.2\n            double height = 0.4\n        }\n\n        def Capsule "Link"\n        {\n            double radius = 0.1\n            double height = 0.5\n        }\n    }\n}',
  },
  {
    id: "usd-example-2",
    title: "USD Example 2",
    category: "USD",
    lang: "usd",
    description: "USD (.usd) starter model",
    code: '#usda 1.0\n(\n    defaultPrim = "TwoDofArm"\n    upAxis = "Z"\n)\n\ndef Xform "TwoDofArm" {\n    def Xform "link0" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {\n        float physics:mass = 8.0\n        float3 physics:diagonalInertia = (0.8, 0.8, 0.4)\n    }\n\n    def Xform "link1" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {\n        float physics:mass = 4.0\n        float3 physics:diagonalInertia = (0.4, 0.4, 0.2)\n    }\n\n    def Xform "link2" ( prepend apiSchemas = ["PhysicsRigidBodyAPI"] ) {\n        float physics:mass = 2.0\n        float3 physics:diagonalInertia = (0.2, 0.2, 0.1)\n    }\n\n    def PhysicsRevoluteJoint "j1" {\n        rel physics:body0 = </TwoDofArm/link0>\n        rel physics:body1 = </TwoDofArm/link1>\n        uniform token physics:axis = "Z"\n    }\n\n    def PhysicsRevoluteJoint "j2" {\n        rel physics:body0 = </TwoDofArm/link1>\n        rel physics:body1 = </TwoDofArm/link2>\n        uniform token physics:axis = "Y"\n    }\n}',
  },
  {
    id: "usgs-dem-example-1",
    title: "USGS 7.5-Minute DEM Type A Header",
    category: "USGS DEM",
    lang: "usgs-dem",
    description: "USGS DEM (.dem) starter model",
    code: "MT RAINIER EAST, WA                     1   1 0  10  10  4 0.300000000000000D+02 0.300000000000000D+02 0.000000000000000D+00\n    1   1   1   1   1   2   0   2   1440.000000   4392.000000",
  },
  {
    id: "usgs-dem-example-2",
    title: "USGS DEM Elevation Profile Record (Type B)",
    category: "USGS DEM",
    lang: "usgs-dem",
    description: "USGS DEM (.dem) starter model",
    code: "CRATER LAKE WEST, OR                    1   1 0  10  10  4 0.100000000000000D+02 0.100000000000000D+02 0.000000000000000D+00\n    1   1   5   1  550000.0  4750000.0  1850.0  1862  1875  1890  1904  1918",
  },
  {
    id: "verilog-example-1",
    title: "Verilog Example 1",
    category: "Verilog",
    lang: "verilog",
    description: "Verilog (.v) starter model",
    code: "// 4-bit ALU module\n      /* Multi-line\n         block comment */\n      module alu4 #(parameter WIDTH = 4) (\n        input [3:0] a,\n        input [3:0] b,\n        input [2:0] op,\n        output reg [3:0] y,\n        output wire zero\n      );\n        localparam ADD = 3'b000;\n        assign zero = (y == 4'h0);\n        always @(*) begin\n          case (op)\n            3'b000: y = a + b;\n            3'b001: y = a - b;\n            default: y = 4'b0000;\n          endcase\n        end\n      endmodule",
  },
  {
    id: "verilog-example-2",
    title: "Verilog Example 2",
    category: "Verilog",
    lang: "verilog",
    description: "Verilog (.v) starter model",
    code: "module full_adder (a, b, cin, sum, cout);\n        input a, b, cin;\n        output sum, cout;\n        wire s1, c1, c2;\n\n        xor g1 (s1, a, b);\n        xor g2 (sum, s1, cin);\n        and g3 (c1, a, b);\n        and g4 (c2, s1, cin);\n        or  g5 (cout, c1, c2);\n      endmodule\n\n      module top (input x, input y, input ci, output s, output co);\n        full_adder u0 (.a(x), .b(y), .cin(ci), .sum(s), .cout(co));\n      endmodule",
  },
  {
    id: "verilog-a-example-1",
    title: "VERILOG-A Example 1",
    category: "VERILOG-A",
    lang: "verilog-a",
    description: "VERILOG-A (.va) starter model",
    code: "module res(p, n);\n        inout p, n;\n        electrical p, n;\n        parameter real R = 100.0 from (0:inf);\n        analog begin\n          V(p, n) <+ I(p, n) * R;\n        end\n      endmodule",
  },
  {
    id: "verilog-a-example-2",
    title: "VERILOG-A Example 2",
    category: "VERILOG-A",
    lang: "verilog-a",
    description: "VERILOG-A (.va) starter model",
    code: "module resistor(p, n);\n        inout p, n;\n        electrical p, n;\n        parameter real R = 1000.0 from (0:inf);\n\n        analog begin\n          V(p, n) <+ I(p, n) * R;\n        end\n      endmodule",
  },
  {
    id: "vhdl-example-1",
    title: "VHDL Example 1",
    category: "VHDL",
    lang: "vhdl",
    description: "VHDL (.vhd) starter model",
    code: "-- VHDL header comment\nlibrary ieee;\nuse ieee.std_logic_1164.all;\n-- edge check: clk'event and clk = '1'\nsignal bus_a : std_logic_vector(7 downto 0) := X\"A5\";",
  },
  {
    id: "vhdl-example-2",
    title: "VHDL Example 2",
    category: "VHDL",
    lang: "vhdl",
    description: "VHDL (.vhd) starter model",
    code: 'library ieee;\nuse ieee.std_logic_1164.all;\nuse ieee.numeric_std.all;\n\npackage my_pkg is\n  constant WIDTH : integer := 4;\n  type state_t is (IDLE, RUN, DONE);\nend package my_pkg;\n\npackage body my_pkg is\n  constant INTERNAL_C : integer := 1;\nend package body my_pkg;\n\nentity demo_unit is\n  generic (\n    N : integer := 4\n  );\n  port (\n    clk   : in  std_logic;\n    rst   : in  std_logic;\n    sel   : in  std_logic_vector(1 downto 0);\n    a, b  : in  std_logic_vector(3 downto 0);\n    y     : out std_logic_vector(3 downto 0)\n  );\nend entity demo_unit;\n\narchitecture rtl of demo_unit is\n  signal mux_out : std_logic_vector(3 downto 0);\n  signal tmp_s   : std_logic;\n\n  component inv_gate is\n    port (\n      i : in  std_logic;\n      o : out std_logic\n    );\n  end component inv_gate;\nbegin\n  -- Conditional concurrent assignment (when ... else)\n  mux_out <= a when sel = "00" else b;\n\n  -- Selected concurrent assignment (with ... select)\n  with sel select\n    tmp_s <= \'0\' when "00",\n             \'1\' when others;\n\n  -- Component instantiation with port map\n  u_inv : inv_gate port map (i => rst, o => tmp_s);\n\n  -- Clocked process with variable, if/elsif/else, case, and for loop\n  p_main : process(clk, rst)\n    variable acc : std_logic_vector(3 downto 0);\n  begin\n    if rst = \'1\' then\n      y <= (others => \'0\');\n    elsif rising_edge(clk) then\n      acc := mux_out;\n      case sel is\n        when "00" =>\n          y <= acc;\n        when "01" | "10" =>\n          for k in 0 to 3 loop\n            y(k) <= acc(k);\n          end loop;\n        when others =>\n          null;\n      end case;\n    end if;\n  end process p_main;\nend architecture rtl;',
  },
  {
    id: "waterml-example-1",
    title: "WATERML Example 1",
    category: "WATERML",
    lang: "waterml",
    description: "WATERML (.waterml) starter model",
    code: '<?xml version="1.0" encoding="UTF-8"?>\n<wml2:Collection xmlns:wml2="http://www.opengis.net/waterml/2.0"\n                 xmlns:gml="http://www.opengis.net/gml/3.2"\n                 xmlns:om="http://www.opengis.net/om/2.0"\n                 xmlns:xlink="http://www.w3.org/1999/xlink"\n                 gml:id="COLLECTION_TEST_01">\n  <wml2:observationMember>\n    <om:OM_Observation gml:id="OBS_01">\n      <om:observedProperty xlink:title="Discharge"/>\n      <om:featureOfInterest>\n        <wml2:MonitoringPoint gml:id="MP_01">\n          <gml:identifier>GAGE_01</gml:identifier>\n          <gml:name>Gage Station 1</gml:name>\n        </wml2:MonitoringPoint>\n      </om:featureOfInterest>\n      <om:result>\n        <wml2:MeasurementTimeseries gml:id="TS_01">\n          <wml2:defaultPointMetadata>\n            <wml2:DefaultTVPMeasurementMetadata>\n              <wml2:uom code="m3/s"/>\n              <wml2:interpolationType xlink:title="Instantaneous"/>\n            </wml2:DefaultTVPMeasurementMetadata>\n          </wml2:defaultPointMetadata>\n          <wml2:point>\n            <wml2:MeasurementTVP>\n              <wml2:time>2026-05-01T00:00:00Z</wml2:time>\n              <wml2:value>45.0</wml2:value>\n            </wml2:MeasurementTVP>\n          </wml2:point>\n        </wml2:MeasurementTimeseries>\n      </om:result>\n    </om:OM_Observation>\n  </wml2:observationMember>\n</wml2:Collection>',
  },
  {
    id: "waterml-example-2",
    title: "WATERML Example 2",
    category: "WATERML",
    lang: "waterml",
    description: "WATERML (.waterml) starter model",
    code: ',\n              unitCode: "m3/s",\n            },\n          }),\n        },\n        {\n          ruleName: "WaterMlMonitoringPointToSysmlAttribute",\n          sourceLang: "waterml",\n          targetLang: "sysml2",\n          perturbTargetProp: "elevationM",\n          makeSource: (i, rand) => ({\n            kind: "MonitoringPoint",\n            name:',
  },
];
