// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Curated stdlib catalog entries and standalone fallback source bundles so
 * Editor Hub packages mount deterministically even in offline/browser-only
 * workspaces where local `.zip` archives or registry endpoints are unavailable.
 */

export interface CuratedCatalogMeta {
  packageName: string;
  version: string;
  filename: string;
  language: string;
  files: Record<string, string>;
  icons?: Record<string, string>;
}

const SVG_ATTRS = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"';

export const CURATED_PACKAGE_FALLBACKS: Record<string, CuratedCatalogMeta> = {
  PlanarMechanics: {
    packageName: "PlanarMechanics",
    version: "1.6.1",
    filename: "PlanarMechanics-1.6.1.zip",
    language: "modelica",
    files: {
      "PlanarMechanics/package.mo": `package PlanarMechanics "2D planar multi-body mechanical systems library"
  connector Frame "2D planar mechanical coordinate frame"
    Real x "Horizontal position [m]";
    Real y "Vertical position [m]";
    Real phi "Planar orientation angle [rad]";
    flow Real fx "Horizontal force [N]";
    flow Real fy "Vertical force [N]";
    flow Real t "Planar torque [N.m]";
  end Frame;

  package Parts "Rigid planar bodies and point masses"
    model Fixed "Fixed planar frame origin"
      parameter Real r[2] = {0, 0} "Fixed origin [m]";
      PlanarMechanics.Frame frame_b;
    equation
      frame_b.x = r[1];
      frame_b.y = r[2];
      frame_b.phi = 0;
    end Fixed;

    model BodyCylinder "Rigid planar link with mass and rotational inertia"
      parameter Real m = 1.0 "Mass [kg]";
      parameter Real I = 0.1 "Moment of inertia [kg.m2]";
      parameter Real length = 0.5 "Link length [m]";
      PlanarMechanics.Frame frame_a;
      PlanarMechanics.Frame frame_b;
    equation
      frame_b.x = frame_a.x + length * cos(frame_a.phi);
      frame_b.y = frame_a.y + length * sin(frame_a.phi);
      frame_b.phi = frame_a.phi;
      frame_a.fx + frame_b.fx = m * der(der(frame_a.x));
      frame_a.fy + frame_b.fy = m * der(der(frame_a.y));
      frame_a.t + frame_b.t = I * der(der(frame_a.phi));
    end BodyCylinder;
  end Parts;

  package Joints "Planar kinematic joints"
    model Revolute "Planar 1-DOF revolute pin joint"
      PlanarMechanics.Frame frame_a;
      PlanarMechanics.Frame frame_b;
      Real phi(start = 0) "Relative rotation angle [rad]";
      Real w(start = 0) "Relative angular velocity [rad/s]";
    equation
      w = der(phi);
      frame_b.x = frame_a.x;
      frame_b.y = frame_a.y;
      frame_b.phi = frame_a.phi + phi;
      frame_a.fx + frame_b.fx = 0;
      frame_a.fy + frame_b.fy = 0;
      frame_b.t = 0;
      frame_a.t = 0;
    end Revolute;

    model Prismatic "Planar 1-DOF translational slider joint"
      PlanarMechanics.Frame frame_a;
      PlanarMechanics.Frame frame_b;
      Real s(start = 0) "Relative displacement [m]";
    equation
      frame_b.x = frame_a.x + s * cos(frame_a.phi);
      frame_b.y = frame_a.y + s * sin(frame_a.phi);
      frame_b.phi = frame_a.phi;
      frame_a.fx + frame_b.fx = 0;
      frame_a.fy + frame_b.fy = 0;
      frame_a.t + frame_b.t = 0;
    end Prismatic;
  end Joints;

  package Examples "Runnable multi-body planar mechanism examples"
    model DoublePendulum "Coupled two-link planar pendulum under gravity"
      PlanarMechanics.Parts.Fixed fixed(r = {0, 0}) annotation(Placement(transformation(extent={{-90,-10},{-70,10}})));
      PlanarMechanics.Joints.Revolute rev1(phi(start = 0.6)) annotation(Placement(transformation(extent={{-46,-10},{-26,10}})));
      PlanarMechanics.Parts.BodyCylinder link1(m = 1.2, length = 0.5) annotation(Placement(transformation(extent={{-4,-10},{20,10}})));
      PlanarMechanics.Joints.Revolute rev2(phi(start = -0.4)) annotation(Placement(transformation(extent={{42,-10},{62,10}})));
      PlanarMechanics.Parts.BodyCylinder link2(m = 0.8, length = 0.4) annotation(Placement(transformation(extent={{82,-10},{106,10}})));
    equation
      connect(fixed.frame_b, rev1.frame_a) annotation(Line(points={{-70,0},{-46,0}}, color={37,99,235}));
      connect(rev1.frame_b, link1.frame_a) annotation(Line(points={{-26,0},{-4,0}}, color={37,99,235}));
      connect(link1.frame_b, rev2.frame_a) annotation(Line(points={{20,0},{42,0}}, color={37,99,235}));
      connect(rev2.frame_b, link2.frame_a) annotation(Line(points={{62,0},{82,0}}, color={37,99,235}));
    end DoublePendulum;
  end Examples;
end PlanarMechanics;
`,
    },
    icons: {
      "PlanarMechanics.Joints.Revolute": `<svg ${SVG_ATTRS}><line x1="6" y1="32" x2="22" y2="32" stroke="#2563eb" stroke-width="3"/><line x1="42" y1="32" x2="58" y2="32" stroke="#2563eb" stroke-width="3"/><circle cx="32" cy="32" r="11" stroke="#1e293b" stroke-width="2.5" fill="#e0f2fe"/><circle cx="32" cy="32" r="4" fill="#2563eb"/><path d="M22 17 A15 15 0 0 1 42 17" stroke="#0891b2" stroke-width="2" fill="none"/></svg>`,
      "PlanarMechanics.Parts.BodyCylinder": `<svg ${SVG_ATTRS}><rect x="12" y="24" width="40" height="16" rx="8" stroke="#1e293b" stroke-width="2.5" fill="#dbeafe"/><circle cx="18" cy="32" r="3.5" fill="#2563eb"/><circle cx="46" cy="32" r="3.5" fill="#2563eb"/><line x1="4" y1="32" x2="12" y2="32" stroke="#2563eb" stroke-width="2.5"/><line x1="52" y1="32" x2="60" y2="32" stroke="#2563eb" stroke-width="2.5"/></svg>`,
      "PlanarMechanics.Parts.Fixed": `<svg ${SVG_ATTRS}><line x1="16" y1="40" x2="48" y2="40" stroke="#1e293b" stroke-width="3"/><line x1="20" y1="40" x2="14" y2="50" stroke="#64748b" stroke-width="2"/><line x1="28" y1="40" x2="22" y2="50" stroke="#64748b" stroke-width="2"/><line x1="36" y1="40" x2="30" y2="50" stroke="#64748b" stroke-width="2"/><line x1="44" y1="40" x2="38" y2="50" stroke="#64748b" stroke-width="2"/><line x1="32" y1="40" x2="32" y2="20" stroke="#2563eb" stroke-width="2.5"/><rect x="28" y="14" width="8" height="8" stroke="#2563eb" stroke-width="2"/></svg>`,
    },
  },

  Buildings: {
    packageName: "Buildings",
    version: "11.0.0",
    filename: "Buildings-11.0.0.zip",
    language: "modelica",
    files: {
      "Buildings/package.mo": `package Buildings "LBNL Modelica Buildings Library — HVAC, district energy & building envelope"
  connector FluidPort "Thermofluid port for HVAC piping networks"
    Real p(start = 101325) "Absolute pressure [Pa]";
    flow Real m_flow "Mass flow rate [kg/s]";
  end FluidPort;

  package Fluid "Hydronic and air-side thermofluid HVAC components"
    package Movers "Pumps and fans"
      model FlowControlled_m_flow "Centrifugal pump or fan with prescribed mass flow rate"
        parameter Real m_flow_nominal = 1.0 "Nominal mass flow rate [kg/s]";
        Buildings.FluidPort port_a;
        Buildings.FluidPort port_b;
        Real dp "Pressure rise [Pa]";
      equation
        port_a.m_flow = m_flow_nominal;
        port_a.m_flow + port_b.m_flow = 0;
        dp = port_b.p - port_a.p;
      end FlowControlled_m_flow;
    end Movers;

    package MixingVolumes "Lumped fluid control volumes"
      model MixingVolume "Well-mixed thermofluid tank or room air volume"
        parameter Real V = 1.0 "Volume [m3]";
        parameter Real T_start = 293.15 "Initial temperature [K]";
        Buildings.FluidPort port_a;
        Buildings.FluidPort port_b;
        Real T(start = T_start) "Fluid temperature [K]";
      equation
        port_a.p = port_b.p;
        port_a.m_flow + port_b.m_flow = 0;
        V * 1.2 * 1005 * der(T) = 0;
      end MixingVolume;
    end MixingVolumes;

    package Actuators "Control valves and dampers"
      model TwoWayEqualPercentage "Two-way equal-percentage hydronic control valve"
        parameter Real kFixed = 0.5 "Flow coefficient";
        Buildings.FluidPort port_a;
        Buildings.FluidPort port_b;
        input Real y = 1.0 "Normalized valve opening [0..1]";
      equation
        port_a.m_flow + port_b.m_flow = 0;
        port_a.m_flow = y * kFixed * (port_a.p - port_b.p);
      end TwoWayEqualPercentage;
    end Actuators;
  end Fluid;

  package Examples "Runnable HVAC hydronic & zone thermal examples"
    model HydronicHeatingLoop "Closed hydronic circulation loop with pump, modulating valve & thermal zone volume"
      Buildings.Fluid.Movers.FlowControlled_m_flow pump(m_flow_nominal = 1.2) annotation(Placement(transformation(extent={{-75,15},{-51,39}})));
      Buildings.Fluid.Actuators.TwoWayEqualPercentage valve(kFixed = 0.6) annotation(Placement(transformation(extent={{-12,15},{12,39}})));
      Buildings.Fluid.MixingVolumes.MixingVolume zoneTank(V = 2.5, T_start = 294.15) annotation(Placement(transformation(extent={{52,-12},{80,18}})));
    equation
      pump.port_a.p = 101325;
      connect(pump.port_b, valve.port_a) annotation(Line(points={{-51,27},{-12,27}}, color={2,132,199}));
      connect(valve.port_b, zoneTank.port_a) annotation(Line(points={{12,27},{52,27},{52,3}}, color={2,132,199}));
      connect(zoneTank.port_b, pump.port_a) annotation(Line(points={{80,3},{92,3},{92,-30},{-88,-30},{-88,27},{-75,27}}, color={2,132,199}));
    end HydronicHeatingLoop;
  end Examples;
end Buildings;
`,
    },
    icons: {
      "Buildings.Fluid.Movers.FlowControlled_m_flow": `<svg ${SVG_ATTRS}><line x1="4" y1="32" x2="16" y2="32" stroke="#0284c7" stroke-width="3"/><line x1="48" y1="32" x2="60" y2="32" stroke="#0284c7" stroke-width="3"/><circle cx="32" cy="32" r="16" stroke="#0369a1" stroke-width="2.5" fill="#e0f2fe"/><polygon points="25,21 45,32 25,43" fill="#0284c7"/></svg>`,
      "Buildings.Fluid.MixingVolumes.MixingVolume": `<svg ${SVG_ATTRS}><rect x="14" y="12" width="36" height="40" rx="5" stroke="#0369a1" stroke-width="2.5" fill="#e0f2fe"/><path d="M16 32 Q24 28 32 32 T48 32 L48 50 L16 50 Z" fill="#38bdf8" opacity="0.45"/><line x1="4" y1="24" x2="14" y2="24" stroke="#0284c7" stroke-width="3"/><line x1="50" y1="40" x2="60" y2="40" stroke="#0284c7" stroke-width="3"/></svg>`,
      "Buildings.Fluid.Actuators.TwoWayEqualPercentage": `<svg ${SVG_ATTRS}><line x1="4" y1="36" x2="16" y2="36" stroke="#0284c7" stroke-width="3"/><line x1="48" y1="36" x2="60" y2="36" stroke="#0284c7" stroke-width="3"/><polygon points="16,24 32,36 16,48" stroke="#1e293b" stroke-width="2.2" fill="#bae6fd"/><polygon points="48,24 32,36 48,48" stroke="#1e293b" stroke-width="2.2" fill="#bae6fd"/><line x1="32" y1="36" x2="32" y2="16" stroke="#1e293b" stroke-width="2.2"/><path d="M22 16 A10 8 0 0 1 42 16 Z" stroke="#1e293b" stroke-width="2" fill="#94a3b8"/></svg>`,
    },
  },

  "SPICE-Standard": {
    packageName: "SPICE-Standard",
    version: "1.0.0",
    filename: "SPICE-Standard-1.0.0.zip",
    language: "spice",
    files: {
      "diodes.lib": `* SPICE-Standard Diodes Library
* Switching, rectifier, Schottky, Zener, and LED models

.MODEL D1N4148 D(IS=2.52E-9 RS=0.568 N=1.752 BV=100 IBV=100U CJO=4P VJ=0.7 M=0.33 TT=6N)
.MODEL D1N4001 D(IS=14.11E-9 RS=0.03389 N=1.984 BV=50 IBV=10U CJO=25.89P VJ=0.7 M=0.33 TT=5.7U)
.MODEL D1N4007 D(IS=7.02E-9 RS=0.034 N=1.8 BV=1000 IBV=5U CJO=10P VJ=0.7 M=0.33 TT=2U)
.MODEL D1N5819 D(IS=31.7U RS=0.05 N=1.05 BV=40 IBV=1M CJO=110P VJ=0.4 M=0.4)
.MODEL D1N4733A D(IS=1E-14 RS=1.2 N=1.0 BV=5.1 IBV=20M CJO=100P)
.MODEL DBAV99 D(IS=2.5E-9 RS=0.6 N=1.75 BV=85 IBV=10U CJO=1.5P TT=4N)
.MODEL LED_RED D(IS=9.32E-12 RS=4.2 N=3.73 BV=5 IBV=10U CJO=20P)
.MODEL LED_GREEN D(IS=1.2E-12 RS=3.8 N=3.9 BV=5 IBV=10U CJO=18P)
`,
      "bjt.lib": `* SPICE-Standard Bipolar Junction Transistors (BJT) Library
* General-purpose NPN and PNP small-signal and power BJTs

.MODEL Q2N2222 NPN(IS=14.34F BF=255.9 VAF=74.03 IKF=0.2847 ISE=14.34F NE=1.307 BR=6.092 VAR=24 ISC=0 NC=2 RB=10 RC=1 RE=0.2 CJE=22P VJE=0.75 MJE=0.33 CJC=7.3P VJC=0.75 MJC=0.33 TF=411P TR=46.9N)
.MODEL Q2N2907 PNP(IS=650.6E-18 BF=231.7 VAF=115.7 IKF=1.079 ISE=54.81F NE=1.829 BR=3.563 RB=10 RC=0.715 RE=0.2 CJE=19.82P VJE=0.75 MJE=0.33 CJC=14.7P VJC=0.75 MJC=0.53 TF=603.7P TR=111.3N)
.MODEL Q2N3904 NPN(IS=6.734F BF=416.4 VAF=74.03 IKF=0.06678 ISE=6.734F NE=1.259 BR=0.7371 RB=10 RC=1 RE=0.2 CJE=4.493P VJE=0.75 MJE=0.2593 CJC=3.638P VJC=0.75 MJC=0.3085 TF=301.2P TR=239.5N)
.MODEL Q2N3906 PNP(IS=1.41F BF=180.7 VAF=18.7 IKF=0.08 ISE=1.41F NE=1.5 BR=4.977 RB=10 RC=2.6 RE=0.5 CJE=8.06P VJE=0.75 MJE=0.33 CJC=10.4P VJC=0.75 MJC=0.33 TF=179.3P TR=66.4N)
.MODEL QBC547B NPN(IS=23.9F BF=294.3 VAF=63.2 IKF=0.135 ISE=23.9F NE=1.54 BR=7.94 RB=10 RC=0.5 RE=0.3 CJE=12P CJC=4.5P TF=450P TR=50N)
.MODEL QBC557B PNP(IS=20F BF=270 VAF=45 IKF=0.12 ISE=20F NE=1.5 BR=5 RB=10 RC=0.6 RE=0.3 CJE=11P CJC=5P TF=500P TR=60N)
.MODEL QTIP31C NPN(IS=100F BF=80 VAF=100 IKF=3.0 RB=2 RC=0.05 RE=0.02 CJE=120P CJC=60P TF=5N TR=200N)
.MODEL QTIP32C PNP(IS=100F BF=80 VAF=100 IKF=3.0 RB=2 RC=0.05 RE=0.02 CJE=120P CJC=60P TF=5N TR=200N)
`,
      "mosfet.lib": `* SPICE-Standard MOSFET & JFET Library
* Small-signal, logic-level, and power FETs

.MODEL M2N7000 NMOS(VTO=2.1 KP=0.32 LAMBDA=0.01 RD=0.5 RS=0.5 CGSO=15P CGDO=4P CBD=20P)
.MODEL MBS170 NMOS(VTO=2.0 KP=0.35 LAMBDA=0.015 RD=0.4 RS=0.4 CGSO=18P CGDO=5P CBD=22P)
.MODEL MBSS138 NMOS(VTO=1.3 KP=0.45 LAMBDA=0.01 RD=0.8 RS=0.8 CGSO=12P CGDO=3P CBD=15P)
.MODEL MIRF540N NMOS(VTO=3.5 KP=22.0 LAMBDA=0.005 RD=0.03 RS=0.015 CGSO=800P CGDO=120P CBD=500P)
.MODEL MIRF9540N PMOS(VTO=-3.5 KP=14.0 LAMBDA=0.005 RD=0.06 RS=0.025 CGSO=900P CGDO=150P CBD=600P)
.MODEL J2N5457 NJF(VTO=-1.5 BETA=1.125M LAMBDA=2.3M RD=1 RS=1 CGS=4.6P CGD=4P)
`,
      "opamps.lib": `* SPICE-Standard Operational Amplifiers, Comparators & Analog ICs
* Behavioral macromodels

.SUBCKT LM741 INP INN VCC VEE OUT
RIN INP INN 2MEG
EGAIN NINT 0 INP INN 200K
RP1 NINT NPOLE 1K
CP1 NPOLE 0 15.9U
EOUT OUT 0 NPOLE 0 1
ROUT OUT 0 75
.ENDS LM741

.SUBCKT TL072 INP INN VCC VEE OUT
RIN INP INN 1000G
EGAIN NINT 0 INP INN 200K
RP1 NINT NPOLE 1K
CP1 NPOLE 0 5.3U
EOUT OUT 0 NPOLE 0 1
ROUT OUT 0 50
.ENDS TL072

.SUBCKT LM358 INP INN VCC VEE OUT
RIN INP INN 2MEG
EGAIN NINT 0 INP INN 100K
RP1 NINT NPOLE 1K
CP1 NPOLE 0 15.9U
EOUT OUT 0 NPOLE 0 1
ROUT OUT 0 50
.ENDS LM358

.SUBCKT LM324 INP INN VCC VEE OUT
RIN INP INN 2MEG
EGAIN NINT 0 INP INN 100K
RP1 NINT NPOLE 1K
CP1 NPOLE 0 15.9U
EOUT OUT 0 NPOLE 0 1
ROUT OUT 0 50
.ENDS LM324

.SUBCKT OP07 INP INN VCC VEE OUT
RIN INP INN 50MEG
EGAIN NINT 0 INP INN 400K
RP1 NINT NPOLE 1K
CP1 NPOLE 0 26.5U
EOUT OUT 0 NPOLE 0 1
ROUT OUT 0 60
.ENDS OP07

.SUBCKT LM7805 IN GND OUT
RBIAS IN GND 1K
VREF NREF GND DC 5.0
EOUT OUT GND NREF GND 1
ROUT OUT GND 0.02
.ENDS LM7805
`,
      "examples/SallenKeyFilter.cir": `* Second-Order Sallen-Key Low-Pass Filter (fc = 1 kHz)
V1 in 0 SIN(0 1.0 1000) AC 1.0
R1 in n1 10k
R2 n1 out 10k
C1 n1 out 15.9n
C2 out 0 15.9n
Rload out 0 100k
.tran 10u 5m
.ac dec 20 10 100k
.end
`,
    },
    icons: {
      D1N4148: `<svg ${SVG_ATTRS}><line x1="6" y1="32" x2="22" y2="32" stroke="#2563eb" stroke-width="2.5"/><polygon points="22,18 42,32 22,46" stroke="#2563eb" stroke-width="2.5" fill="#dbeafe"/><line x1="42" y1="18" x2="42" y2="46" stroke="#2563eb" stroke-width="3"/><line x1="42" y1="32" x2="58" y2="32" stroke="#2563eb" stroke-width="2.5"/></svg>`,
      Q2N2222: `<svg ${SVG_ATTRS}><circle cx="34" cy="32" r="20" stroke="#64748b" stroke-width="1.8"/><line x1="8" y1="32" x2="26" y2="32" stroke="#2563eb" stroke-width="2.5"/><line x1="26" y1="18" x2="26" y2="46" stroke="#1e293b" stroke-width="3"/><line x1="26" y1="25" x2="44" y2="12" stroke="#2563eb" stroke-width="2.5"/><line x1="26" y1="39" x2="44" y2="52" stroke="#2563eb" stroke-width="2.5"/><polygon points="43,51 35,50 40,44" fill="#2563eb"/></svg>`,
      M2N7000: `<svg ${SVG_ATTRS}><line x1="8" y1="40" x2="22" y2="40" stroke="#2563eb" stroke-width="2.5"/><line x1="22" y1="20" x2="22" y2="44" stroke="#1e293b" stroke-width="2.5"/><line x1="28" y1="18" x2="28" y2="46" stroke="#1e293b" stroke-width="2.5" stroke-dasharray="6 3"/><line x1="28" y1="22" x2="48" y2="22" stroke="#2563eb" stroke-width="2.5"/><line x1="48" y1="22" x2="48" y2="10" stroke="#2563eb" stroke-width="2.5"/><line x1="28" y1="42" x2="48" y2="42" stroke="#2563eb" stroke-width="2.5"/><line x1="48" y1="42" x2="48" y2="54" stroke="#2563eb" stroke-width="2.5"/></svg>`,
      LM741: `<svg ${SVG_ATTRS}><polygon points="14,12 52,32 14,52" stroke="#2563eb" stroke-width="2.5" fill="#eff6ff"/><line x1="4" y1="24" x2="14" y2="24" stroke="#2563eb" stroke-width="2.5"/><line x1="4" y1="40" x2="14" y2="40" stroke="#2563eb" stroke-width="2.5"/><line x1="52" y1="32" x2="60" y2="32" stroke="#2563eb" stroke-width="2.5"/><text x="18" y="28" font-size="12" fill="#ef4444" font-family="monospace">-</text><text x="18" y="44" font-size="12" fill="#2563eb" font-family="monospace">+</text></svg>`,
    },
  },

  "IEEE-Test-Feeders": {
    packageName: "IEEE-Test-Feeders",
    version: "1.0.0",
    filename: "IEEE-Test-Feeders-1.0.0.zip",
    language: "opendss",
    files: {
      "IEEEFeeders/package.mo": `package IEEEFeeders "IEEE 13-Bus, 34-Bus & 123-Bus distribution test feeders"
  model IEEE13Node "IEEE 13-Node unbalanced radial distribution feeder (4.16 kV)"
    parameter Real Vbase_kV = 4.16 "Nominal line-to-line voltage [kV]";
    Real Vpu(start = 1.0) "Substation bus voltage [p.u.]";
  equation
    der(Vpu) = 0;
  end IEEE13Node;

  model IEEE34Node "IEEE 34-Node long lightly-loaded rural feeder (24.9 kV)"
    parameter Real Vbase_kV = 24.9 "Nominal line-to-line voltage [kV]";
    Real Vpu(start = 1.02) "Regulated bus voltage [p.u.]";
  equation
    der(Vpu) = 0;
  end IEEE34Node;

  model IEEE123Node "IEEE 123-Node meshed/radial distribution feeder benchmark"
    parameter Real Vbase_kV = 4.16 "Nominal line-to-line voltage [kV]";
    Real Vpu(start = 1.0) "Feeder head voltage [p.u.]";
  equation
    der(Vpu) = 0;
  end IEEE123Node;
end IEEEFeeders;
`,
    },
  },

  "PSSE-Standard-Dynamics": {
    packageName: "PSSE-Standard-Dynamics",
    version: "1.0.0",
    filename: "PSSE-Standard-Dynamics-1.0.0.zip",
    language: "psse",
    files: {
      "PSSEDynamics/package.mo": `package PSSEDynamics "Standard IEEE/WECC synchronous machine, exciter, governor & IBR dynamic models"
  model GENROU "Round-rotor synchronous generator dynamic model"
    parameter Real H = 4.5 "Inertia constant [s]";
    parameter Real D = 1.0 "Damping factor [p.u.]";
    Real delta(start = 0.4) "Rotor angle [rad]";
    Real omega(start = 0.0) "Rotor speed deviation [p.u.]";
  equation
    der(delta) = 376.991 * omega;
    2 * H * der(omega) = -D * omega;
  end GENROU;

  model EXST1 "IEEE Type ST1 potential-source controlled-rectifier excitation system"
    parameter Real Ka = 200.0 "Regulator gain";
    parameter Real Ta = 0.02 "Regulator time constant [s]";
    Real Efd(start = 1.5) "Field voltage [p.u.]";
  equation
    Ta * der(Efd) + Efd = 1.5;
  end EXST1;

  model REGC_A "WECC renewable energy generator/converter Type-A grid-following model"
    parameter Real Tg = 0.02 "Converter current control time constant [s]";
    Real Ip(start = 0.8) "Active current command [p.u.]";
  equation
    Tg * der(Ip) + Ip = 0.8;
  end REGC_A;
end PSSEDynamics;
`,
    },
  },

  "IEEE-Transmission-Benchmarks": {
    packageName: "IEEE-Transmission-Benchmarks",
    version: "1.0.0",
    filename: "IEEE-Transmission-Benchmarks-1.0.0.zip",
    language: "psse",
    files: {
      "IEEETransmission/package.mo": `package IEEETransmission "IEEE 14, 30, 57 & 118-bus transmission benchmark grids"
  model IEEE14Bus "IEEE 14-Bus transmission test system"
    parameter Integer nBuses = 14;
    Real freqHz(start = 60.0) "System frequency [Hz]";
  equation
    der(freqHz) = 0;
  end IEEE14Bus;

  model IEEE118Bus "IEEE 118-Bus bulk power transmission benchmark"
    parameter Integer nBuses = 118;
    Real freqHz(start = 60.0) "System frequency [Hz]";
  equation
    der(freqHz) = 0;
  end IEEE118Bus;
end IEEETransmission;
`,
    },
  },

  "Standard-Robots": {
    packageName: "Standard-Robots",
    version: "1.0.0",
    filename: "Standard-Robots-1.0.0.zip",
    language: "urdf",
    files: {
      "StandardRobots/package.mo": `package StandardRobots "Industrial and collaborative articulated robot kinematic & dynamic models"
  model UR5 "Universal Robots UR5 6-DOF collaborative manipulator"
    parameter Integer dof = 6;
    Real q1(start = 0) "Base shoulder pan angle [rad]";
    Real q2(start = -1.57) "Shoulder lift angle [rad]";
  equation
    der(q1) = 0.2;
    der(q2) = 0;
  end UR5;

  model FrankaPanda "Franka Emika Panda 7-DOF torque-controlled research robot"
    parameter Integer dof = 7;
    Real q1(start = 0) "Joint 1 angle [rad]";
  equation
    der(q1) = 0;
  end FrankaPanda;

  model KukaIIWA14 "KUKA LBR iiwa 14 R820 7-axis lightweight robot"
    parameter Integer dof = 7;
    Real q1(start = 0) "Joint 1 angle [rad]";
  equation
    der(q1) = 0;
  end KukaIIWA14;
end StandardRobots;
`,
      "StandardRobots/cobot_macros.xacro": `<?xml version="1.0"?>
<robot xmlns:xacro="http://www.ros.org/wiki/xacro" name="standard_robot_macros">
  <xacro:macro name="cylinder_inertial" params="mass radius length">
    <inertial>
      <mass value="\${mass}" />
      <inertia
        ixx="\${(1.0/12.0) * mass * (3.0 * radius * radius + length * length)}"
        ixy="0.0" ixz="0.0"
        iyy="\${(1.0/12.0) * mass * (3.0 * radius * radius + length * length)}"
        iyz="0.0"
        izz="\${0.5 * mass * radius * radius}" />
    </inertial>
  </xacro:macro>
  <xacro:macro name="box_inertial" params="mass x y z">
    <inertial>
      <mass value="\${mass}" />
      <inertia
        ixx="\${(1.0/12.0) * mass * (y * y + z * z)}"
        ixy="0.0" ixz="0.0"
        iyy="\${(1.0/12.0) * mass * (x * x + z * z)}"
        iyz="0.0"
        izz="\${(1.0/12.0) * mass * (x * x + y * y)}" />
    </inertial>
  </xacro:macro>
</robot>
`,
    },
  },

  "AUTOSAR-Metamodels": {
    packageName: "AUTOSAR-Metamodels",
    version: "4.4.0",
    filename: "AUTOSAR-Metamodels-4.4.0.zip",
    language: "autosar",
    files: {
      "AUTOSAR/package.mo": `package AUTOSAR "AUTOSAR Classic & Adaptive software component architecture definitions"
  block ApplicationSwComponentType "AUTOSAR Atomic Application Software Component"
    input Real RPort_VehicleSpeed = 0.0 "Receiver port vehicle speed [m/s]";
    output Real PPort_TorqueRequest "Provider port torque request [N.m]";
  equation
    PPort_TorqueRequest = 12.5 * (20.0 - RPort_VehicleSpeed);
  end ApplicationSwComponentType;
end AUTOSAR;
`,
    },
  },

  "EPANET-Benchmark-Networks": {
    packageName: "EPANET-Benchmark-Networks",
    version: "2.2.0",
    filename: "EPANET-Benchmark-Networks-2.2.0.zip",
    language: "epanet",
    files: {
      "EPANET/package.mo": `package EPANET "EPA pressurized municipal water distribution benchmark networks"
  model PressurizedPipe "Hazen-Williams / Darcy-Weisbach pressurized water main"
    parameter Real length = 500.0 "Pipe length [m]";
    parameter Real diameter = 0.3 "Internal diameter [m]";
    Real Q_flow(start = 0.08) "Volumetric flow rate [m3/s]";
  equation
    der(Q_flow) = 0;
  end PressurizedPipe;

  model Net3Municipal "EPANET Net3 dual-source municipal water system with storage tanks"
    Real tankHead(start = 42.0) "Elevated tank hydraulic head [m]";
  equation
    der(tankHead) = -0.01;
  end Net3Municipal;
end EPANET;
`,
    },
  },

  "SWMM-Reference-Networks": {
    packageName: "SWMM-Reference-Networks",
    version: "5.2.0",
    filename: "SWMM-Reference-Networks-5.2.0.zip",
    language: "swmm",
    files: {
      "SWMM/package.mo": `package SWMM "EPA stormwater runoff, detention basin & open-channel hydraulic models"
  model SubcatchmentRunoff "Nonlinear reservoir urban catchment runoff model"
    parameter Real area_ha = 12.5 "Subcatchment area [ha]";
    Real depth(start = 0.0) "Surface ponding depth [m]";
  equation
    der(depth) = 0;
  end SubcatchmentRunoff;
end SWMM;
`,
    },
  },

  "STEP-Fasteners": {
    packageName: "STEP-Fasteners",
    version: "1.0.0",
    filename: "STEP-Fasteners-1.0.0.zip",
    language: "step",
    files: {
      "STEPFasteners/package.mo": `package STEPFasteners "ISO 4762, ISO 4017 & ISO 4032 standard mechanical fasteners"
  record M8x30_SocketCapScrew "ISO 4762 M8x30 hexagon socket head cap screw"
    parameter Real nominalDiameter_mm = 8.0;
    parameter Real length_mm = 30.0;
    parameter Real headDiameter_mm = 13.0;
  end M8x30_SocketCapScrew;

  record M8_HexNut "ISO 4032 M8 hexagon regular nut"
    parameter Real nominalDiameter_mm = 8.0;
    parameter Real thickness_mm = 6.8;
  end M8_HexNut;
end STEPFasteners;
`,
      "STEPFasteners/M8x30_SocketCapScrew.step": `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ISO 4762 M8x30 Socket Head Cap Screw'),'2;1');
FILE_NAME('M8x30_SocketCapScrew.step','2026-04-01T00:00:00',('ModelScript'),(''),'','','');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('managed model based 3d engineering');
#2 = PRODUCT_CONTEXT('',#1,'mechanical');
#3 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#10 = PRODUCT('ISO4762_M8x30','ISO 4762 M8x30 Socket Cap Screw','',(#2));
#11 = PRODUCT_DEFINITION_FORMATION('1','Rev A',#10);
#12 = PRODUCT_DEFINITION('design','',#11,#3);
#20 = CARTESIAN_POINT('Origin',(0.0,0.0,0.0));
#21 = CARTESIAN_POINT('Top',(0.0,0.0,30.0));
#22 = DIRECTION('Z',(0.0,0.0,1.0));
#23 = DIRECTION('X',(1.0,0.0,0.0));
#24 = AXIS2_PLACEMENT_3D('BaseAx',#20,#22,#23);
#25 = AXIS2_PLACEMENT_3D('TopAx',#21,#22,#23);
#30 = CYLINDRICAL_SURFACE('ShankCyl',#24,4.0);
#31 = PLANE('BotPlane',#24);
#32 = PLANE('TopPlane',#25);
#33 = CIRCLE('BotCirc',#24,4.0);
#34 = CIRCLE('TopCirc',#25,4.0);
#35 = CARTESIAN_POINT('VBot',(4.0,0.0,0.0));
#36 = CARTESIAN_POINT('VTop',(4.0,0.0,30.0));
#37 = VERTEX_POINT('VPBot',#35);
#38 = VERTEX_POINT('VPTop',#36);
#39 = EDGE_CURVE('ECBot',#37,#37,#33,.T.);
#40 = EDGE_CURVE('ECTop',#38,#38,#34,.T.);
#41 = ORIENTED_EDGE('',*,*,#39,.T.);
#42 = ORIENTED_EDGE('',*,*,#39,.F.);
#43 = ORIENTED_EDGE('',*,*,#40,.T.);
#44 = ORIENTED_EDGE('',*,*,#40,.F.);
#45 = EDGE_LOOP('ELBot',(#42));
#46 = EDGE_LOOP('ELTop',(#43));
#47 = EDGE_LOOP('ELCylBot',(#41));
#48 = EDGE_LOOP('ELCylTop',(#44));
#49 = FACE_OUTER_BOUND('FBBot',#45,.T.);
#50 = FACE_OUTER_BOUND('FBTop',#46,.T.);
#51 = FACE_OUTER_BOUND('FBCyl1',#47,.T.);
#52 = FACE_BOUND('FBCyl2',#48,.T.);
#53 = ADVANCED_FACE('FBot',(#49),#31,.F.);
#54 = ADVANCED_FACE('FTop',(#50),#32,.T.);
#55 = ADVANCED_FACE('FShank',(#51,#52),#30,.T.);
#56 = CLOSED_SHELL('ShankShell',(#53,#54,#55));
#57 = MANIFOLD_SOLID_BREP('M8x30_Shank',#56);
#58 = ADVANCED_BREP_SHAPE_REPRESENTATION('ISO4762_M8x30',(#57,#24),#60);
#60 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#61)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#62)) REPRESENTATION_CONTEXT('Context3D','3D') );
#61 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.0E-5),#62,'distance_accuracy_value','');
#62 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );
ENDSEC;
END-ISO-10303-21;
`,
    },
  },

  "OpenSCAD-MCAD": {
    packageName: "OpenSCAD-MCAD",
    version: "1.0.0",
    filename: "OpenSCAD-MCAD-1.0.0.zip",
    language: "scad",
    files: {
      "MCAD/gears.scad": `// ModelScript Cleanroom MCAD Parametric Spur Gear Library (upstream OpenSCAD MCAD compatible)
function gear_pitch_radius(teeth, mod) = (teeth * mod) / 2;
function gear_outer_radius(teeth, mod) = gear_pitch_radius(teeth, mod) + mod;
function gear_root_radius(teeth, mod) = gear_pitch_radius(teeth, mod) - 1.25 * mod;

module spur_gear(teeth = 18, mod = 2.0, thickness = 10.0, bore_r = 4.0) {
  r_pitch = gear_pitch_radius(teeth, mod);
  r_root = gear_root_radius(teeth, mod);
  tooth_w = mod * 1.45;
  tooth_h = mod * 2.25;
  difference() {
    union() {
      cylinder(h = thickness, r = r_root, center = false);
      for (k = [0 : teeth - 1]) {
        rotate([0, 0, k * (360 / teeth)])
          translate([r_pitch, 0, thickness / 2])
            cube([tooth_h, tooth_w, thickness], center = true);
      }
    }
    if (bore_r > 0) {
      translate([0, 0, -1])
        cylinder(h = thickness + 2, r = bore_r, center = false);
    }
  }
}

module gear(
  number_of_teeth = 15,
  circular_pitch = false,
  diametral_pitch = false,
  pressure_angle = 28,
  clearance = 0.2,
  gear_thickness = 5,
  rim_thickness = 8,
  hub_thickness = 10,
  bore_diameter = 5
) {
  mod = (circular_pitch != false) ? (circular_pitch / 180) : ((diametral_pitch != false) ? (25.4 / diametral_pitch) : 2.0);
  spur_gear(teeth = number_of_teeth, mod = mod, thickness = max(gear_thickness, rim_thickness), bore_r = bore_diameter / 2);
}
`,
      "MCAD/nuts_and_bolts.scad": `// ModelScript Cleanroom MCAD Nuts & Bolts Library (upstream OpenSCAD MCAD compatible)
METRIC = 1;
IMPERIAL = 25.4;

function courseStandardMetricThreadPitch(size) =
  (size <= 2) ? 0.4 :
  (size <= 2.5) ? 0.45 :
  (size <= 3) ? 0.5 :
  (size <= 4) ? 0.7 :
  (size <= 5) ? 0.8 :
  (size <= 6) ? 1.0 :
  (size <= 8) ? 1.25 : 1.5;

function _nut_flat_radius(size) = (size * 1.8) / 2;
function _nut_thickness(size) = size * 0.8;

module boltHole(size, length, tolerance = 0.0001, proj = -1) {
  r = size / 2 + tolerance;
  if (proj == -1) {
    cylinder(h = length, r = r, center = false);
  } else {
    circle(r = r);
  }
}

module nutHole(size, units = METRIC, tolerance = 0.0001, proj = -1) {
  s = size * units;
  r = _nut_flat_radius(s) + tolerance;
  h = _nut_thickness(s) + tolerance;
  if (proj == -1) {
    cylinder(h = h, r = r, $fn = 6, center = false);
  } else {
    circle(r = r, $fn = 6);
  }
}
`,
      "MCAD/servos.scad": `// ModelScript Cleanroom MCAD Hobby Servos Library (upstream OpenSCAD MCAD compatible)
module alignds420(position = [0, 0, 0], rotation = [0, 0, 0], screws = 0, axle_lenght = 0) {
  translate(position) rotate(rotation) {
    translate([-6, -6, -18]) cube([12, 23, 24], center = false);
    translate([-6, -10.5, -3]) cube([12, 32, 2.5], center = false);
    cylinder(h = 4 + axle_lenght, r = 2.4, center = false);
    if (screws > 0) {
      for (dy = [-8.5, 19.5]) {
        translate([0, dy, -4]) cylinder(h = 6, r = 1.1, center = false);
      }
    }
  }
}

module towerprosg90(position = [0, 0, 0], rotation = [0, 0, 0], screws = 0, axle_lenght = 0) {
  translate(position) rotate(rotation) {
    translate([-6, -6, -18]) cube([12.2, 22.8, 22.5], center = false);
    translate([-6, -10.5, -2.5]) cube([12.2, 32.0, 2.5], center = false);
    cylinder(h = 4 + axle_lenght, r = 2.4, center = false);
    if (screws > 0) {
      for (dy = [-8.5, 19.5]) {
        translate([0, dy, -4]) cylinder(h = 6, r = 1.0, center = false);
      }
    }
  }
}

module futabas3003(position = [0, 0, 0], rotation = [0, 0, 0]) {
  translate(position) rotate(rotation) {
    translate([-10, -10, -28]) cube([20, 40, 36], center = false);
    translate([-10, -17, -10]) cube([20, 54, 2.5], center = false);
    cylinder(h = 5, r = 3.0, center = false);
  }
}
`,
      "MCAD/boxes.scad": `// ModelScript Cleanroom MCAD Rounded Box Library (upstream OpenSCAD MCAD compatible)
module roundedBox(size, radius, sidesonly) {
  rot = [ [0,0,0], [90,0,90], [90,90,0] ];
  if (sidesonly) {
    cube(size - [2*radius, 0, 0], true);
    cube(size - [0, 2*radius, 0], true);
    for (x = [radius - size[0]/2, -radius + size[0]/2], y = [radius - size[1]/2, -radius + size[1]/2]) {
      translate([x, y, 0]) cylinder(r = radius, h = size[2], center = true);
    }
  } else {
    cube([size[0], size[1]-radius*2, size[2]-radius*2], center = true);
    cube([size[0]-radius*2, size[1], size[2]-radius*2], center = true);
    cube([size[0]-radius*2, size[1]-radius*2, size[2]], center = true);
    for (axis = [0 : 2]) {
      for (x = [radius - size[axis]/2, -radius + size[axis]/2], y = [radius - size[(axis+1)%3]/2, -radius + size[(axis+1)%3]/2]) {
        rotate(rot[axis]) translate([x, y, 0]) cylinder(h = size[(axis+2)%3] - 2*radius, r = radius, center = true);
      }
    }
    for (x = [radius - size[0]/2, -radius + size[0]/2], y = [radius - size[1]/2, -radius + size[1]/2], z = [radius - size[2]/2, -radius + size[2]/2]) {
      translate([x, y, z]) sphere(r = radius);
    }
  }
}
`,
    },
  },

  "OpenUSD-Materials": {
    packageName: "OpenUSD-Materials",
    version: "1.0.0",
    filename: "OpenUSD-Materials-1.0.0.zip",
    language: "usd",
    files: {
      "UsdMaterials/EngineeringMaterials.usda": `#usda 1.0
(
    defaultPrim = "EngineeringMaterials"
    metersPerUnit = 1.0
    upAxis = "Z"
)

def Scope "EngineeringMaterials"
{
    def Material "BrushedAluminum"
    {
        token outputs:surface.connect = </EngineeringMaterials/BrushedAluminum/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.76, 0.79, 0.84)
            float inputs:metallic = 0.88
            float inputs:roughness = 0.28
            token outputs:surface
        }
    }

    def Material "AnodizedCobalt"
    {
        token outputs:surface.connect = </EngineeringMaterials/AnodizedCobalt/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.14, 0.42, 0.78)
            float inputs:metallic = 0.72
            float inputs:roughness = 0.24
            token outputs:surface
        }
    }

    def Material "CarbonFiber"
    {
        token outputs:surface.connect = </EngineeringMaterials/CarbonFiber/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.14, 0.16, 0.19)
            float inputs:metallic = 0.25
            float inputs:roughness = 0.42
            token outputs:surface
        }
    }
}
`,
    },
  },

  "QIF-Metrology-Resources": {
    packageName: "QIF-Metrology-Resources",
    version: "3.0.0",
    filename: "QIF-Metrology-Resources-3.0.0.zip",
    language: "qif",
    files: {
      "QIFResources/ZeissConturaCMM.qif": `<?xml version="1.0" encoding="UTF-8"?>
<QIFDocument xmlns="http://qifstandards.org/xsd/qif3" versionQIF="3.0.0" idMax="10">
  <QPId>a1b2c3d4-1111-4222-8333-444455556666</QPId>
  <MeasurementResources>
    <MeasurementDevices n="1">
      <CMM id="1">
        <Name>ZEISS CONTURA G2 Bridge CMM</Name>
        <CalibrationUncertainty>0.0018</CalibrationUncertainty>
      </CMM>
    </MeasurementDevices>
  </MeasurementResources>
</QIFDocument>
`,
    },
  },
};

let cachedLibcFallback: CuratedCatalogMeta | null = null;

export function findCuratedPackageFallback(name: string): CuratedCatalogMeta | undefined {
  const lower = name.trim().toLowerCase();
  for (const [key, meta] of Object.entries(CURATED_PACKAGE_FALLBACKS)) {
    if (key.toLowerCase() === lower || meta.packageName.toLowerCase() === lower) {
      return meta;
    }
  }
  return undefined;
}

export async function findCuratedPackageFallbackAsync(name: string): Promise<CuratedCatalogMeta | undefined> {
  const syncMatch = findCuratedPackageFallback(name);
  if (syncMatch) return syncMatch;
  const lower = name.trim().toLowerCase();
  if (lower === "libc" || lower === "c-stdlib" || lower === "c_stdlib") {
    if (!cachedLibcFallback) {
      const { C_STD_LIB_HEADERS, C_STD_LIB_NAME, C_STD_LIB_VERSION } = await import("@modelscript/c/stdlib");
      cachedLibcFallback = {
        packageName: C_STD_LIB_NAME,
        version: C_STD_LIB_VERSION,
        filename: `${C_STD_LIB_NAME}-${C_STD_LIB_VERSION}.zip`,
        language: "c",
        files: Object.fromEntries(Object.entries(C_STD_LIB_HEADERS).map(([rel, src]) => [`include/${rel}`, src])),
      };
    }
    return cachedLibcFallback;
  }
  return undefined;
}
