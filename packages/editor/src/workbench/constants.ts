// SPDX-License-Identifier: AGPL-3.0-or-later

import { useMemo } from "react";
import {
  getLanguageFlagKey,
  isEnableAllFlagsEnvActive,
  isLanguageEnabledInFlags,
  readBrowserFlagOverride,
  useEditorHost,
  useEditorFeatureFlags as useFeatureFlags,
} from "../host";
import { GENERATED_LANGUAGE_DEFAULTS } from "./generated/language-defaults.generated";
import { RETRO64_ATOPILE_CODE, RETRO64_GERBER_CODE, RETRO64_KICAD_PCB } from "./pcb-retro64-examples";

export const defaultCode = `model Untitled
  Modelica.Blocks.Sources.Sine sine(f = 1)
    annotation(Placement(transformation(origin = {-46, 22}, extent = {{-10, -10}, {10, 10}})));
  Modelica.Blocks.Continuous.Integrator integrator
    annotation(Placement(transformation(origin = {10, 22}, extent = {{-10, -10}, {10, 10}})));
equation
  connect(sine.y, integrator.u)
    annotation(Line(points = {{-35, 22}, {-2, 22}}, color = {0, 0, 127}));
  annotation(
    Icon(coordinateSystem(preserveAspectRatio = false)),
    Diagram(coordinateSystem(preserveAspectRatio = false))
  );
end Untitled;
`;

export const SIMULATION_COLORS: string[] = [
  "#58a6ff",
  "#3fb950",
  "#f0883e",
  "#a371f7",
  "#f778ba",
  "#79c0ff",
  "#d29922",
  "#ff7b72",
  "#56d364",
  "#bc8cff",
];

export interface EditorIconShapeTool {
  id: string;
  label: string;
  title: string;
  shortcut?: string | undefined;
  /** Inline 16x16 SVG inner markup for the toolbar icon */
  iconSvg: string;
  primitive: Record<string, unknown>;
}

export interface EditorDiagramTypeOption {
  id: string;
  label: string;
  iconTools?: readonly EditorIconShapeTool[] | undefined;
}

export const MODELICA_ICON_SHAPE_TOOLS: readonly EditorIconShapeTool[] = [
  {
    id: "rect",
    label: "Rect",
    title: "Add Rectangle",
    shortcut: "R",
    iconSvg:
      '<rect x="2.25" y="3.5" width="11.5" height="9" rx="1.4" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35"/>',
    primitive: {
      "@type": "Rectangle",
      extent: [
        [-60, -40],
        [60, 40],
      ],
      lineColor: [8, 145, 178],
      fillColor: [224, 242, 254],
      fillPattern: "FillPattern.Solid",
    },
  },
  {
    id: "ellipse",
    label: "Ellipse",
    title: "Add Ellipse",
    shortcut: "O",
    iconSvg:
      '<ellipse cx="8" cy="8" rx="5.75" ry="4.75" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35"/>',
    primitive: {
      "@type": "Ellipse",
      extent: [
        [-40, -40],
        [40, 40],
      ],
      lineColor: [8, 145, 178],
      fillColor: [255, 255, 255],
      fillPattern: "FillPattern.Solid",
    },
  },
  {
    id: "line",
    label: "Line",
    title: "Add Line",
    shortcut: "L",
    iconSvg:
      '<line x1="3" y1="13" x2="13" y2="3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="3" cy="13" r="1.4" fill="currentColor"/><circle cx="13" cy="3" r="1.4" fill="currentColor"/>',
    primitive: {
      "@type": "Line",
      points: [
        [-60, 0],
        [60, 0],
      ],
      color: [15, 23, 42],
    },
  },
  {
    id: "polygon",
    label: "Polygon",
    title: "Add Polygon",
    shortcut: "P",
    iconSvg:
      '<polygon points="8,2.4 13.5,12.6 2.5,12.6" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><circle cx="8" cy="2.4" r="1.15" fill="currentColor"/><circle cx="13.5" cy="12.6" r="1.15" fill="currentColor"/><circle cx="2.5" cy="12.6" r="1.15" fill="currentColor"/>',
    primitive: {
      "@type": "Polygon",
      points: [
        [0, 50],
        [-45, -35],
        [45, -35],
        [0, 50],
      ],
      lineColor: [8, 145, 178],
      fillColor: [224, 242, 254],
      fillPattern: "FillPattern.Solid",
    },
  },
  {
    id: "text",
    label: "Text",
    title: "Add Text (%name)",
    shortcut: "T",
    iconSvg:
      '<path d="M3.2 4V3h9.6v1M8 3v10M5.8 13h4.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    primitive: {
      "@type": "Text",
      extent: [
        [-70, -18],
        [70, 18],
      ],
      textString: "%name",
      textColor: [15, 23, 42],
    },
  },
];

export type EditorSyntaxFamily =
  | "modelica"
  | "sysml2"
  | "step"
  | "owl2"
  | "scad"
  | "c"
  | "fortran"
  | "spice"
  | "xml"
  | "json"
  | "ini"
  | "csv"
  | "verilog-a"
  | "plcopen"
  | "simulink"
  | "plaintext";

export type EditorDefaultView = "diagram" | "3d" | "simulation" | "inspector" | "code";

export interface EditorLanguageInfo {
  id: string;
  name: string;
  label?: string | undefined;
  tier?: "beta" | "alpha" | "pre-alpha" | undefined;
  ext: string;
  extensions: string[];
  family: EditorSyntaxFamily;
  defaultCode: string;
  defaultFiles?: Record<string, string> | undefined;
  defaultActiveFile?: string | undefined;
  supportsDiagram: boolean;
  supportsSimulation: boolean;
  supports3d: boolean;
  /** Preferred default visualizer/editor view for this language (defaults to diagram, or 3d when 2D diagram is unsupported). */
  defaultView?: EditorDefaultView | undefined;
  /** Whether to open in split code+visualizer mode by default (defaults to true unless defaultView is "code"). */
  defaultSplit?: boolean | undefined;
  diagramTypes?: EditorDiagramTypeOption[];
  featureFlag?: string | undefined;
  hiddenByDefault?: boolean | undefined;
}

let preAlphaFlagKeysCache: ReadonlySet<string> | null = null;
function isPreAlphaLanguageFlag(flagKey: string): boolean {
  if (!preAlphaFlagKeysCache) {
    preAlphaFlagKeysCache = new Set(
      BASE_EDITOR_LANGUAGES.filter((lang) => lang.tier === "pre-alpha").map(
        (lang) => lang.featureFlag ?? getLanguageFlagKey(lang.id),
      ),
    );
  }
  return preAlphaFlagKeysCache.has(flagKey);
}

export function isLanguageFlagEnabled(langIdOrFlagKey?: string, defaultEnabled = true): boolean {
  if (!langIdOrFlagKey) return defaultEnabled;
  const flagKey = langIdOrFlagKey.startsWith("lang_") ? langIdOrFlagKey : getLanguageFlagKey(langIdOrFlagKey);
  const explicitOverride = readBrowserFlagOverride(flagKey);
  if (explicitOverride !== undefined) return explicitOverride;
  if (isEnableAllFlagsEnvActive()) return true;
  if (isPreAlphaLanguageFlag(flagKey)) {
    const labsOverride = readBrowserFlagOverride("editor_labs");
    if (labsOverride !== undefined) return labsOverride;
    return false;
  }
  return defaultEnabled;
}

const BASE_EDITOR_LANGUAGES: readonly EditorLanguageInfo[] = [
  {
    id: "modelica",
    name: "Modelica-compat",
    tier: "beta",
    ext: "mo",
    extensions: [".mo", ".mos", ".msim"],
    family: "modelica",
    defaultCode,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
    diagramTypes: [
      { id: "diagram", label: "Diagram" },
      { id: "icon", label: "Icon", iconTools: MODELICA_ICON_SHAPE_TOOLS },
    ],
  },
  {
    id: "modelscript",
    name: "ModelScript",
    tier: "beta",
    ext: "msx",
    extensions: [".msx", ".modelscript"],
    family: "modelica",
    featureFlag: "lang_modelscript",
    hiddenByDefault: true,
    defaultCode: `model Oscillator
  parameter Real omega = 6.2831853;
  Real x(start = 1.0);
  Real v(start = 0.0);
equation
  der(x) = v;
  der(v) = -omega ^ 2 * x;
end Oscillator;
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
    diagramTypes: [
      { id: "diagram", label: "Diagram" },
      { id: "icon", label: "Icon" },
    ],
  },
  {
    id: "ampl",
    name: "AMPL-compat",
    tier: "beta",
    ext: "ampl",
    extensions: [".ampl", ".mod", ".dat"],
    family: "modelica",
    defaultCode: `# Production Planning Linear Program (AMPL)
var x1 >= 0;
var x2 >= 0;

maximize Profit:
  3 * x1 + 5 * x2;

s.t. Labor:
  x1 <= 4;

s.t. Machine:
  2 * x2 <= 12;

s.t. Resource:
  3 * x1 + 2 * x2 <= 18;
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "sysml2",
    name: "SysML v2-compat",
    tier: "beta",
    ext: "sysml",
    extensions: [".sysml", ".sysml2", ".kerml"],
    family: "sysml2",
    defaultCode: `package VehicleSystem {
  part def Vehicle {
    attribute mass : Real = 1500.0;
    part engine : Engine;
    part transmission : Transmission;
  }
  part def Engine {
    attribute maxPower : Real = 180.0;
  }
  part def Transmission {
    attribute gearRatio : Real = 3.42;
  }
}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
    diagramTypes: [
      { id: "IBD", label: "IBD" },
      { id: "BDD", label: "BDD" },
      { id: "StateMachine", label: "State" },
      { id: "Requirement", label: "Requirements" },
      { id: "Activity", label: "Activity" },
      { id: "Sequence", label: "Sequence" },
      { id: "Parametric", label: "Parametric" },
      { id: "UseCase", label: "Use Case" },
      { id: "Package", label: "Package" },
    ],
  },
  {
    id: "step",
    name: "STEP (ISO 10303-21)",
    tier: "beta",
    ext: "step",
    extensions: [".step", ".stp", ".p21"],
    family: "step",
    defaultCode: `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ModelScript STEP Example'),'2;1');
FILE_NAME('document.step','2026-01-01T00:00:00',('ModelScript'),(''), '','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#10 = CARTESIAN_POINT('Origin',(0.0,0.0,0.0));
#20 = DIRECTION('Z_Axis',(0.0,0.0,1.0));
#30 = DIRECTION('X_Axis',(1.0,0.0,0.0));
#40 = AXIS2_PLACEMENT_3D('Placement',#10,#20,#30);
ENDSEC;
END-ISO-10303-21;
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "owl2",
    name: "OWL 2 Functional",
    tier: "beta",
    ext: "owl",
    extensions: [".owl", ".ofn", ".fss", ".owl2", ".ttl", ".owx", ".rdf"],
    family: "owl2",
    defaultCode: `Prefix(:=<http://example.org/engineering#>)
Prefix(owl:=<http://www.w3.org/2002/07/owl#>)

Ontology(<http://example.org/engineering>
  Declaration(Class(:Component))
  Declaration(Class(:Sensor))
  Declaration(Class(:Actuator))
  SubClassOf(:Sensor :Component)
  SubClassOf(:Actuator :Component)
)
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: false,
    diagramTypes: [
      { id: "All", label: "All Entities" },
      { id: "Taxonomy", label: "Class Taxonomy" },
      { id: "Properties", label: "Properties & Domains" },
    ],
  },
  {
    id: "scad",
    name: "OpenSCAD",
    tier: "beta",
    ext: "scad",
    extensions: [".scad"],
    family: "scad",
    defaultCode: `// Parametric mounting bracket
$fn = 48;
difference() {
  cube([40, 30, 8], center = true);
  cylinder(h = 12, r = 6, center = true);
}
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "csv",
    name: "CSV",
    tier: "beta",
    ext: "csv",
    extensions: [".csv", ".tsv"],
    family: "csv",
    defaultCode: `time,voltage,current
0.0,0.0,0.0
0.1,3.3,0.12
0.2,4.8,0.24
0.3,5.0,0.25
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
  },
  {
    id: "c",
    name: "C",
    tier: "alpha",
    ext: "c",
    extensions: [".c", ".h"],
    family: "c",
    defaultCode: `// Embedded PI controller step
double pi_step(double setpoint, double measurement, double *integral, double dt) {
  const double kp = 1.5;
  const double ki = 0.4;
  double error = setpoint - measurement;
  *integral += error * dt;
  return kp * error + ki * (*integral);
}
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: false,
    defaultView: "code",
  },
  {
    id: "fortran",
    name: "Fortran",
    tier: "alpha",
    ext: "f90",
    extensions: [".f90", ".f95", ".f03", ".f08", ".f", ".for"],
    family: "fortran",
    defaultCode: `program harmonic_oscillator
  implicit none
  real(8) :: x = 1.0d0, v = 0.0d0, dt = 0.01d0, omega = 6.2831853d0
  integer :: i
  do i = 1, 100
    v = v - (omega ** 2) * x * dt
    x = x + v * dt
  end do
end program harmonic_oscillator
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: false,
    defaultView: "code",
  },
  {
    id: "spice",
    name: "SPICE",
    tier: "beta",
    ext: "cir",
    extensions: [".cir", ".sp", ".net", ".lib", ".sub"],
    family: "spice",
    defaultCode: `* RC Low-Pass Filter
V1 in 0 SIN(0 5 1k)
R1 in out 1k
C1 out 0 100n
.tran 10u 5m
.end
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "verilog-a",
    name: "Verilog-A-compat",
    tier: "pre-alpha",
    ext: "va",
    extensions: [".va", ".vams"],
    family: "verilog-a",
    defaultCode: `\`include "disciplines.vams"

module resistor(p, n);
  inout p, n;
  electrical p, n;
  parameter real R = 1000.0 from (0:inf);

  analog begin
    V(p, n) <+ R * I(p, n);
  end
endmodule
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "pscad",
    name: "PSCAD-compat",
    tier: "beta",
    ext: "pscx",
    extensions: [".pscx", ".pslx", ".pswx", ".psmx"],
    family: "xml",
    defaultCode: `<project name="SimpleGrid" version="5.0.1">
  <definitions>
    <definition name="Main">
      <schematic>
        <User classid="UserCmp" id="u1" name="master:source_3" x="126" y="180">
          <paramlist>
            <param name="Name" value="Vsrc" />
            <param name="Vm" value="230.0 [kV]" />
            <param name="F0" value="60.0 [Hz]" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="u2" name="master:rlc" x="288" y="180">
          <paramlist>
            <param name="Name" value="Load1" />
            <param name="R" value="50.0 [ohm]" />
            <param name="L" value="0.15 [H]" />
          </paramlist>
        </User>
        <Wire classid="WireOrthogonal" id="w1" x="162" y="180">
          <vertex x="0" y="0" />
          <vertex x="108" y="0" />
        </Wire>
      </schematic>
    </definition>
  </definitions>
</project>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "psse",
    name: "PSS/E-compat",
    tier: "beta",
    ext: "raw",
    extensions: [".raw", ".dyr", ".seq", ".sav", ".sld", ".drw", ".con", ".mon", ".sub", ".out"],
    family: "spice",
    defaultCode: `0, 100.0, 33, 0, 1, 60.0 / PSS/E 3-Bus Sample
1, 'BUS_1   ', 230.0, 3, 1, 1, 1, 1.02, 0.0
2, 'BUS_2   ', 230.0, 2, 1, 1, 1, 1.01, -1.0
3, 'BUS_3   ', 230.0, 1, 1, 1, 1, 1.00, -2.5
0 / END OF BUS DATA, BEGIN LOAD DATA
3, '1 ', 1, 1, 1, 120.0, 40.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
1, '1 ', 70.0, 20.0, 100.0, -50.0, 1.02, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 150.0, 0.0
2, '1 ', 50.0, 15.0, 100.0, -50.0, 1.01, 0, 100.0, 0.0, 0.25, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
1, 2, '1 ', 0.01, 0.05, 0.02, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 1.0
1, 3, '1 ', 0.015, 0.08, 0.03, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 1.0
2, 3, '1 ', 0.01, 0.06, 0.02, 200.0, 200.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 1.0
0 / END OF BRANCH DATA
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "opendss",
    name: "OpenDSS",
    tier: "pre-alpha",
    ext: "dss",
    extensions: [".dss"],
    family: "spice",
    defaultCode: `Clear
New Circuit.Feeder1 basekv=12.47 pu=1.02 phases=3 bus1=SourceBus
New Line.Line1 Phases=3 Bus1=SourceBus Bus2=LoadBus R1=0.19 X1=0.38 Length=1.5 units=km
New Load.Load1 Phases=3 Bus1=LoadBus kV=12.47 kW=1200 kvar=400
Solve
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "powerfactory",
    name: "PowerFactory-compat",
    tier: "beta",
    ext: "dgs",
    extensions: [".dgs", ".pfd", ".dz", ".dsl", ".xml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<PowerFactory version="2024">
  <DataObject class="ElmSubstat" loc_name="Substation_1"></DataObject>
  <DataObject class="ElmSubstat" loc_name="Substation_2"></DataObject>
  <DataObject class="ElmSubstat" loc_name="Substation_3"></DataObject>

  <DataObject class="ElmTerm" loc_name="Bus_1"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>
  <DataObject class="ElmTerm" loc_name="Bus_2"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>
  <DataObject class="ElmTerm" loc_name="Bus_3"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>

  <DataObject class="ElmLne" loc_name="Line_1_2">
    <bus1>Bus_1</bus1>
    <bus2>Bus_2</bus2>
    <dline>20.0</dline>
    <r1>2.42</r1>
    <x1>7.26</x1>
    <b1>15.0</b1>
  </DataObject>

  <DataObject class="ElmLne" loc_name="Line_2_3">
    <bus1>Bus_2</bus1>
    <bus2>Bus_3</bus2>
    <dline>15.0</dline>
    <r1>1.81</r1>
    <x1>5.44</x1>
    <b1>12.0</b1>
  </DataObject>

  <DataObject class="ElmLne" loc_name="Line_1_3">
    <bus1>Bus_1</bus1>
    <bus2>Bus_3</bus2>
    <dline>25.0</dline>
    <r1>3.02</r1>
    <x1>9.07</x1>
    <b1>18.0</b1>
  </DataObject>

  <DataObject class="ElmSym" loc_name="Gen_1">
    <bus1>Bus_1</bus1>
    <pgini>70.0</pgini>
    <qgini>15.0</qgini>
    <usetp>1.02</usetp>
  </DataObject>

  <DataObject class="ElmSym" loc_name="Gen_3">
    <bus1>Bus_3</bus1>
    <pgini>30.0</pgini>
    <qgini>10.0</qgini>
    <usetp>1.00</usetp>
  </DataObject>

  <DataObject class="ElmLod" loc_name="Load_2">
    <bus1>Bus_2</bus1>
    <plini>80.0</plini>
    <qlini>25.0</qlini>
  </DataObject>
</PowerFactory>
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "comtrade",
    name: "COMTRADE / Oscillography",
    tier: "alpha",
    ext: "cfg",
    extensions: [".cfg", ".dat", ".cff", ".c37"],
    family: "ini",
    defaultCode: `Station,Device,2013
4,3A,1D
1,Ia,A,,A,0.001,0,0,-32768,32767,1,1,S
2,Ib,B,,A,0.001,0,0,-32768,32767,1,1,S
3,Ic,C,,A,0.001,0,0,-32768,32767,1,1,S
4,Trip,A,,0,0,0,0
60
1
4000,1000
01/01/2026,00:00:00.000000
01/01/2026,00:00:00.250000
ASCII
1
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "plcopen",
    name: "PLCopen-compat / IEC 61131-3",
    tier: "pre-alpha",
    ext: "st",
    extensions: [".st", ".plcopen", ".iec"],
    family: "plcopen",
    defaultCode: `PROGRAM PumpControl
VAR_INPUT
  TankLevel : REAL := 45.0;
  SetPoint : REAL := 60.0;
  HighLevelTrip : BOOL := FALSE;
END_VAR
VAR_OUTPUT
  PumpActive : BOOL := FALSE;
  AlarmLatch : BOOL := FALSE;
END_VAR
VAR
  HysteresisBand : REAL := 5.0;
END_VAR

AlarmLatch := HighLevelTrip OR (TankLevel > 95.0);

IF AlarmLatch THEN
  PumpActive := FALSE;
ELSIF TankLevel < SetPoint - HysteresisBand THEN
  PumpActive := TRUE;
ELSIF TankLevel > SetPoint + HysteresisBand THEN
  PumpActive := FALSE;
END_IF;
END_PROGRAM
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "simulink",
    name: "Simulink-compat",
    tier: "alpha",
    ext: "mdl",
    extensions: [".mdl", ".slx"],
    family: "simulink",
    defaultCode: `Model {
  Name "FirstOrderPlant"
  System {
    Name "FirstOrderPlant"
    Block {
      BlockType Step
      Name "StepInput"
    }
    Block {
      BlockType TransferFcn
      Name "Plant"
      Numerator "[1]"
      Denominator "[1 2]"
    }
    Line {
      SrcBlock "StepInput"
      SrcPort 1
      DstBlock "Plant"
      DstPort 1
    }
  }
}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "ssp",
    name: "SSP",
    tier: "beta",
    ext: "ssd",
    extensions: [".ssd", ".ssv", ".ssm", ".ssp"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" name="DriveSystem" version="1.0">
  <ssd:System name="Root">
    <ssd:Elements>
      <ssd:Component name="Controller" source="resources/Controller.fmu" />
      <ssd:Component name="Plant" source="resources/Plant.fmu" />
    </ssd:Elements>
  </ssd:System>
</ssd:SystemStructureDescription>
`,
    defaultActiveFile: "SystemStructure.ssd",
    defaultFiles: {
      "SystemStructure.ssd": `<?xml version="1.0" encoding="UTF-8"?>
<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription" name="DriveSystem" version="1.0">
  <ssd:System name="Root">
    <ssd:Elements>
      <ssd:Component name="Controller" source="resources/Controller.fmu" />
      <ssd:Component name="Plant" source="resources/Plant.fmu" />
    </ssd:Elements>
  </ssd:System>
</ssd:SystemStructureDescription>
`,
      "resources/Controller.fmu/modelDescription.xml": `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="Controller" guid="{00000000-0000-0000-0000-000000000001}">
  <ModelVariables>
    <ScalarVariable name="u" valueReference="0" causality="input"><Real start="0.0" /></ScalarVariable>
    <ScalarVariable name="y" valueReference="1" causality="output"><Real /></ScalarVariable>
  </ModelVariables>
</fmiModelDescription>
`,
      "resources/Plant.fmu/modelDescription.xml": `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="Plant" guid="{00000000-0000-0000-0000-000000000002}">
  <ModelVariables>
    <ScalarVariable name="u" valueReference="0" causality="input"><Real start="0.0" /></ScalarVariable>
    <ScalarVariable name="y" valueReference="1" causality="output"><Real /></ScalarVariable>
  </ModelVariables>
</fmiModelDescription>
`,
    },
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "urdf",
    name: "ROS URDF / SDFormat",
    tier: "beta",
    ext: "urdf",
    extensions: [".urdf", ".sdf", ".xacro"],
    family: "xml",
    defaultCode: `<?xml version="1.0"?>
<robot name="two_link_arm">
  <link name="base_link" />
  <link name="arm_link" />
  <joint name="shoulder_joint" type="revolute">
    <parent link="base_link" />
    <child link="arm_link" />
    <origin xyz="0 0 0.25" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-1.57" upper="1.57" effort="50" velocity="2.0" />
  </joint>
</robot>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "usd",
    name: "OpenUSD-compat (Universal Scene Description)",
    tier: "alpha",
    ext: "usda",
    extensions: [".usd", ".usda", ".usdz"],
    family: "c",
    defaultCode: `#usda 1.0
(
    defaultPrim = "DigitalTwinCell"
    metersPerUnit = 1.0
    upAxis = "Z"
)

def Xform "DigitalTwinCell" (
    kind = "assembly"
)
{
    def Xform "BasePedestal" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        bool physics:rigidBodyEnabled = true
        float physics:mass = 24.0
        float3 physics:diagonalInertia = (1.8, 1.8, 0.9)

        def Cylinder "Plinth"
        {
            double radius = 0.45
            double height = 0.25
            uniform token axis = "Z"
            double3 xformOp:translate = (0.0, 0.0, 0.125)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            color3f[] primvars:displayColor = [(0.18, 0.22, 0.28)]
        }

        def Cylinder "Column"
        {
            double radius = 0.16
            double height = 0.70
            uniform token axis = "Z"
            double3 xformOp:translate = (0.0, 0.0, 0.60)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            color3f[] primvars:displayColor = [(0.24, 0.56, 0.88)]
        }
    }

    def Xform "ShoulderLink" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        bool physics:rigidBodyEnabled = true
        float physics:mass = 8.5
        float3 physics:diagonalInertia = (0.6, 0.6, 0.25)
        double3 xformOp:translate = (0.0, 0.0, 1.0)
        float3 xformOp:rotateXYZ = (0.0, 28.0, 0.0)
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateXYZ"]

        def Sphere "ShoulderJoint"
        {
            double radius = 0.19
            color3f[] primvars:displayColor = [(0.92, 0.58, 0.16)]
        }

        def Cube "UpperArm"
        {
            double size = 1.0
            double3 xformOp:translate = (0.45, 0.0, 0.0)
            double3 xformOp:scale = (0.90, 0.16, 0.16)
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
            color3f[] primvars:displayColor = [(0.24, 0.56, 0.88)]
        }

        def Sphere "WristEndEffector"
        {
            double radius = 0.13
            double3 xformOp:translate = (0.95, 0.0, 0.0)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            color3f[] primvars:displayColor = [(0.22, 0.78, 0.52)]
        }
    }

    def PhysicsRevoluteJoint "ShoulderRevolute"
    {
        rel physics:body0 = </DigitalTwinCell/BasePedestal>
        rel physics:body1 = </DigitalTwinCell/ShoulderLink>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -2.35619
        float physics:upperLimit = 2.35619
    }
}
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "adams",
    name: "Adams-compat",
    tier: "alpha",
    ext: "adm",
    extensions: [".adm", ".cmd", ".acf"],
    family: "ini",
    defaultCode: `ADAMS/View Pendulum Dataset
PART/1, GROUND
PART/2, MASS = 2.5, CM = 20, IP = 0.1, 0.1, 0.1
MARKER/10, PART = 1, QP = 0, 0, 0
MARKER/20, PART = 2, QP = 0, -0.5, 0
JOINT/1, REVOLUTE, I = 10, J = 20
ACCGRAV/JGRAV = -9.80665
END
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "simpack",
    name: "SIMPACK-compat",
    tier: "alpha",
    ext: "spck",
    extensions: [".spck", ".sim", ".sub"],
    family: "ini",
    defaultCode: `! SIMPACK Multibody Model
header.title = 'QuarterCar'
body.chassis.mass = 350.0
body.wheel.mass = 40.0
joint.suspension.type = 'prismatic'
force.spring.k = 28000.0
force.damper.c = 1800.0
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "gensys",
    name: "GENSYS-compat",
    tier: "beta",
    ext: "tsimf",
    extensions: [".tsimf", ".gen", ".runf", ".mplotf", ".optif", ".fresf"],
    family: "ini",
    defaultCode: `## GENSYS Railway Vehicle Dynamics
func const v_kmh = 160.0
mass m_car c_body 0.0 0.0 -1.8  32000.0 32000.0 32000.0  50000.0 800000.0 800000.0
coupl k_primary k_z  c_body c_bogie  1.2e6
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "cfd",
    name: "CFD (SU2/OpenFOAM-compat)",
    tier: "pre-alpha",
    ext: "su2",
    extensions: [".su2", ".cfd", ".cfg", ".cfgt"],
    family: "ini",
    defaultCode: `% SU2 Compressible Flow Configuration
SOLVER= EULER
MATH_PROBLEM= DIRECT
MACH_NUMBER= 0.8
AOA= 1.25
FREESTREAM_PRESSURE= 101325.0
FREESTREAM_TEMPERATURE= 288.15
MESH_FILENAME= mesh_naca0012.su2
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "fea",
    name: "FEA (Abaqus/NASTRAN-compat)",
    tier: "pre-alpha",
    ext: "inp",
    extensions: [".inp", ".fea", ".inpt", ".bdf", ".fem", ".k"],
    family: "ini",
    defaultCode: `*HEADING
Cantilever Beam Linear Static Analysis
*NODE
1, 0.0, 0.0, 0.0
2, 1.0, 0.0, 0.0
*MATERIAL, NAME=STEEL
*ELASTIC
210.0E9, 0.3
*STEP
*STATIC
*END STEP
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "easy5",
    name: "EASY5-compat",
    tier: "alpha",
    ext: "ez5",
    extensions: [".ez5", ".ezmf", ".easy5", ".ezm", ".ezd", ".eas"],
    family: "ini",
    defaultCode: `TITLE = Electro-Hydraulic Servo Actuator
COMPONENT TF01 TYPE = TF
  PARAMETER K = 12.0, TAU = 0.025
COMPONENT INT1 TYPE = IN
  PARAMETER IC = 0.0
CONNECT TF01.S_OUT TO INT1.S_IN
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "twentysim",
    name: "20-sim-compat Bond Graphs",
    label: "20-sim-compat Bond Graphs",
    tier: "beta",
    ext: "emx",
    extensions: [".emx", ".20sim"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<Document>
  <Model version="4.8" name="MassSpringDamper">
    <Submodel name="Main">
      <Port name="p" direction="none" />
      <Component name="Se" type="Se" parameters="e=10.0" />
      <Component name="J1" type="1" />
      <Component name="I_mass" type="I" parameters="i=2.0" />
      <Component name="R_damp" type="R" parameters="r=1.2" />
      <Component name="C_spring" type="C" parameters="c=0.05" />
      <Bond from="Se" to="J1" />
      <Bond from="J1" to="I_mass" />
      <Bond from="J1" to="R_damp" />
      <Bond from="J1" to="C_spring" />
    </Submodel>
  </Model>
</Document>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "rocets",
    name: "ROCETS",
    tier: "alpha",
    ext: "roc",
    extensions: [".roc", ".rocets", ".deck"],
    family: "ini",
    defaultCode: `TITLE Rocket Engine Cycle Balance
MODULE TURBOPUMP TP_LOX
  EFFICIENCY = 0.76
  PRESSURE_RATIO = 18.5
MODULE CHAMBER MAIN_CC
  PC = 115.0
  MR = 5.8
CONNECT TP_LOX.OUT -> MAIN_CC.LOX_IN
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "olga",
    name: "OLGA-compat",
    tier: "beta",
    ext: "opi",
    extensions: [".opi", ".olga", ".genkey", ".key"],
    family: "ini",
    defaultCode: `! OLGA Multiphase Flow Assurance Case
CASE TITLE = "Subsea Tieback Pipeline"
OPTIONS DTSTART = 0.05, TEND = 600.0
BRANCH LABEL = "FLOWLINE", DIAMETER = 0.254, ROUGHNESS = 4.5E-5
GEOMETRY X = (0.0, 2500.0, 5000.0), Y = (-450.0, -420.0, -100.0)
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "sima",
    name: "SIMA-compat",
    tier: "pre-alpha",
    ext: "sima",
    extensions: [".sima", ".stask"],
    family: "ini",
    defaultCode: `# SIMA Coupled Marine Operations Task
Task FloatingWindTurbine {
  Environment {
    Hs = 4.5
    Tp = 10.2
    WindSpeed = 11.4
  }
  Body SparFloater {
    Mass = 7.46e6
    Draft = 120.0
  }
}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "gtsuite",
    name: "GT-SUITE-compat",
    tier: "alpha",
    ext: "gtm",
    extensions: [".gtm", ".gtp"],
    family: "ini",
    defaultCode: `# GT-SUITE 1D Thermo-Fluid Engine Model
Object FlowSplit "IntakeManifold" {
  Volume = 2.4
  InitialPressure = 1.013
  InitialTemperature = 300.0
}
Object OrificeConn "Throttle" {
  Diameter = 52.0
  DischargeCoeff = 0.88
}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "lps",
    name: "PipelineStudio-compat (LPS)",
    tier: "beta",
    ext: "lps",
    extensions: [".lps", ".lpsx"],
    family: "ini",
    defaultCode: `maxFluents([pump_on, tank_low]).
events([level_drop]).
actions([start_pump]).

if level_drop from T1 to T2 then
  initiate tank_low from T2.

if tank_low at T1 then
  start_pump from T1 to T2,
  initiate pump_on from T2.
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "aspen",
    name: "Aspen-compat",
    tier: "pre-alpha",
    ext: "bkp",
    extensions: [".bkp", ".apw"],
    family: "ini",
    defaultCode: `TITLE "Flash Separation Process"
COMPONENTS
  METHANOL CH4O /
  WATER H2O
FLOWSHEET
  BLOCK FLASH1 IN=FEED OUT=VAPOR LIQUID
BLOCK FLASH1 FLASH2
  PARAM TEMP=78.5 PRES=1.013
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "swmm",
    name: "EPA SWMM",
    tier: "alpha",
    ext: "swmm",
    extensions: [".swmm"],
    family: "ini",
    defaultCode: `[TITLE]
Urban Stormwater Drainage Basin

[JUNCTIONS]
;;Name           Elevation  MaxDepth
J1               105.0      3.0
J2               101.5      3.0

[CONDUITS]
;;Name           FromNode   ToNode     Length     Roughness
C1               J1         J2         180.0      0.013
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "epanet",
    name: "EPA EPANET",
    tier: "alpha",
    ext: "net",
    extensions: [".net"],
    family: "ini",
    defaultCode: `[TITLE]
Municipal Water Distribution Network

[JUNCTIONS]
;ID      Elev    Demand
J1       120.0   15.0
J2       112.0   25.0

[RESERVOIRS]
;ID      Head
R1       165.0

[PIPES]
;ID      Node1   Node2   Length  Diameter Roughness
P1       R1      J1      800.0   300.0    110.0
P2       J1      J2      600.0   250.0    110.0
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "energyplus",
    name: "EnergyPlus",
    tier: "alpha",
    ext: "idf",
    extensions: [".idf", ".epjson"],
    family: "ini",
    defaultCode: `Version, 24.1;

Building,
  OfficeZoneModel,
  0.0,
  City,
  0.04,
  0.4,
  FullExterior,
  25,
  6;

Zone,
  ThermalZone1,
  0.0,
  0.0, 0.0, 0.0,
  1,
  1,
  3.2,
  240.0;
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "touchstone",
    name: "Touchstone (S-parameter)",
    tier: "alpha",
    ext: "s2p",
    extensions: [".s1p", ".s2p", ".s3p", ".s4p", ".snp"],
    family: "csv",
    defaultCode: `! 2-Port Bandpass Filter S-Parameters
# GHz S MA R 50
1.00  0.88 -35.0  0.45  55.0  0.45  55.0  0.88 -35.0
2.40  0.12 -85.0  0.96 -12.0  0.96 -12.0  0.12 -85.0
3.50  0.82 -140.0 0.52 -95.0  0.52 -95.0  0.82 -140.0
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "ibis",
    name: "IBIS",
    tier: "alpha",
    ext: "ibs",
    extensions: [".ibs", ".ebd", ".pkg"],
    family: "ini",
    defaultCode: `[IBIS Ver] 7.0
[File Name] transceiver.ibs
[File Rev] 1.0
[Component] SerDes_IO
[Manufacturer] ModelScript Semiconductor
[Package]
R_pkg 120m 80m 160m
L_pkg 1.8n 1.2n 2.4n
C_pkg 0.6p 0.4p 0.8p
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "opendrive",
    name: "ASAM OpenDRIVE",
    tier: "alpha",
    ext: "xodr",
    extensions: [".xodr"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<OpenDRIVE>
  <header revMajor="1" revMinor="7" name="HighwaySegment" />
  <road name="MainRoad" length="500.0" id="1" junction="-1">
    <planView>
      <geometry s="0.0" x="0.0" y="0.0" hdg="0.0" length="500.0">
        <line />
      </geometry>
    </planView>
  </road>
</OpenDRIVE>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "openscenario",
    name: "ASAM OpenSCENARIO",
    tier: "alpha",
    ext: "xosc",
    extensions: [".xosc", ".osc"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" description="Cut-In Scenario" />
  <Entities>
    <ScenarioObject name="Ego">
      <Vehicle name="EgoVehicle" vehicleCategory="car" />
    </ScenarioObject>
  </Entities>
</OpenSCENARIO>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "relap5",
    name: "RELAP5-compat",
    tier: "alpha",
    ext: "r5",
    extensions: [".r5", ".relap", ".i"],
    family: "ini",
    defaultCode: `= RELAP5 Point Kinetics & Primary Loop Deck
0000100 new transnt
0000105 5.0 10.0
0000201 10.0 0.001 0.05 3 10 100
3000000 point-kinetics
3000001 0 100.0e6 0.0065
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "eclipse",
    name: "ECLIPSE-compat",
    tier: "alpha",
    ext: "data",
    extensions: [".data", ".grdecl", ".inc"],
    family: "ini",
    defaultCode: `-- ECLIPSE Black-Oil Reservoir Deck
RUNSPEC
TITLE
  Five-Spot Waterflood Model
DIMENS
  10 10 3 /
OIL
WATER
END
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "intersect",
    name: "SLB INTERSECT",
    tier: "alpha",
    ext: "ixf",
    extensions: [".ixf", ".ixpy", ".data"],
    family: "ini",
    defaultCode: `RUNSPEC
TITLE
  INTERSECT Waterflood + IxPy Model
DIMENS
  6 6 2 /
OIL
WATER
FIELD_MANAGEMENT {
  WELL_CONSTRAINT P1 { MIN_BHP = 2100.0 }
}
START_PYTHON
well = get_well("P1")
set_constraint(well, "MAX_OIL_RATE", 500.0)
END_PYTHON
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "tnavigator",
    name: "RFD tNavigator",
    tier: "alpha",
    ext: "tnav",
    extensions: [".tnav", ".data", ".dat"],
    family: "ini",
    defaultCode: `RUNSPEC
TITLE
  tNavigator UQ & History Matching Model
DIMENS
  8 8 3 /
OIL
WATER
UNCERTAINTY
  PORO_MULT poro UNIFORM 0.85 1.15 /
/
END
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "cmg",
    name: "CMG (IMEX / GEM / STARS)",
    tier: "alpha",
    ext: "dat",
    extensions: [".dat", ".cmg", ".inc"],
    family: "ini",
    defaultCode: `** CMG IMEX 3D Waterflood Deck
*RESULTS *SIMULATOR *IMEX
*INUNIT *FIELD
*GRID *CART 9 9 3
*DI *CON 120.0
*DJ *CON 120.0
*DK *CON 30.0
*POR *CON 0.22
*PERMI *CON 150.0
*PERMJ *CON 150.0
*PERMK *CON 30.0
*WELL 'PROD1'
*PRODUCER 'PROD1'
*PERF *GEO 'PROD1'
  5 5 1 3
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "nexus",
    name: "Halliburton Nexus",
    tier: "alpha",
    ext: "fcs",
    extensions: [".fcs", ".nx", ".dat"],
    family: "ini",
    defaultCode: `TITLE Coupled Offshore Reservoir & Gathering Network
ENGLISH
GRID 8 8 3
DX 160.0
DY 160.0
DZ 30.0
PORO 0.22
PERMX 210.0
PERMY 210.0
PERMZ 35.0
PINIT 4400.0
WELLSPEC PROD1
  5 5 1 0.25 0.0 15.0
NODES
  WH_P1 WELLHEAD 0.0 0.0
  SEP SEPARATOR 0.0 300.0
CONNS
  LINE_1 WH_P1 SEP 0.5 2500.0
WELLHEAD
  PROD1 WH_P1
TIME 30 60 90
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "sbml",
    name: "SBML",
    tier: "pre-alpha",
    ext: "sbml",
    extensions: [".sbml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core" level="3" version="2">
  <model id="MichaelisMenten" name="Enzyme Kinetics">
    <listOfCompartments>
      <compartment id="cell" size="1.0" constant="true" />
    </listOfCompartments>
    <listOfSpecies>
      <species id="S" compartment="cell" initialConcentration="10.0" />
      <species id="P" compartment="cell" initialConcentration="0.0" />
    </listOfSpecies>
  </model>
</sbml>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "jsbsim",
    name: "JSBSim",
    tier: "alpha",
    ext: "xml",
    extensions: [".xml"],
    family: "xml",
    defaultCode: `<?xml version="1.0"?>
<fdm_config name="UAV_6DOF" version="2.0">
  <metrics>
    <wingarea unit="M2"> 1.85 </wingarea>
    <wingspan unit="M"> 3.20 </wingspan>
    <chord unit="M"> 0.58 </chord>
  </metrics>
  <mass_balance>
    <emptywt unit="KG"> 14.5 </emptywt>
  </mass_balance>
</fdm_config>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "reqif",
    name: "OMG ReqIF",
    tier: "beta",
    ext: "reqif",
    extensions: [".reqif", ".reqifz"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<REQ-IF xmlns="http://www.omg.org/spec/ReqIF/20110401/reqif.xsd">
  <THE-HEADER>
    <REQ-IF-HEADER IDENTIFIER="HDR-1">
      <TITLE>System Safety Requirements</TITLE>
    </REQ-IF-HEADER>
  </THE-HEADER>
  <CORE-CONTENT>
    <REQ-IF-CONTENT>
      <SPEC-OBJECTS>
        <SPEC-OBJECT IDENTIFIER="REQ-001" LONG-NAME="Brake Response Time" />
      </SPEC-OBJECTS>
    </REQ-IF-CONTENT>
  </CORE-CONTENT>
</REQ-IF>
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: false,
  },
  {
    id: "ccsds",
    name: "CCSDS",
    tier: "alpha",
    ext: "oem",
    extensions: [".oem", ".opm", ".omm", ".ocm", ".tdm", ".ndm", ".xtce"],
    family: "ini",
    defaultCode: `CCSDS_OEM_VERS = 2.0
CREATION_DATE = 2026-01-01T00:00:00
ORIGINATOR = MODELSCRIPT

META_START
OBJECT_NAME = LEO_SAT_1
OBJECT_ID = 2026-001A
CENTER_NAME = EARTH
REF_FRAME = EME2000
TIME_SYSTEM = UTC
META_STOP

2026-01-01T00:00:00.000 6878.137 0.0 0.0 0.0 5.385 5.385
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "autosar",
    name: "AUTOSAR-compat",
    tier: "pre-alpha",
    ext: "arxml",
    extensions: [".arxml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<AUTOSAR xmlns="http://autosar.org/schema/r4.0">
  <AR-PACKAGES>
    <AR-PACKAGE>
      <SHORT-NAME>Powertrain</SHORT-NAME>
      <ELEMENTS>
        <APPLICATION-SW-COMPONENT-TYPE>
          <SHORT-NAME>TorqueController</SHORT-NAME>
        </APPLICATION-SW-COMPONENT-TYPE>
      </ELEMENTS>
    </AR-PACKAGE>
  </AR-PACKAGES>
</AUTOSAR>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "qif",
    name: "QIF 3.0 (ISO 23952)",
    tier: "beta",
    ext: "qif",
    extensions: [".qif", ".qif.xml", ".qif.json"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<QIFDocument versionQIF="3.0.0" qpId="f47ac10b-58cc-4372-a567-0e02b2c3d479">
  <Header>
    <Author><Name>NIST MBE Metrology Lab</Name></Author>
    <Application><Name>ModelScript QIF 3.0 Suite</Name></Application>
    <FileUnits><PrimaryUnits><LinearUnit><UnitName>mm</UnitName></LinearUnit></PrimaryUnits></FileUnits>
  </Header>
  <DatumDefinitions>
    <DatumDefinition id="D_A" label="A" featureId="F_BASE"/>
    <DatumDefinition id="D_B" label="B" featureId="F_BORE"/>
  </DatumDefinitions>
  <FeatureNominals>
    <PlaneFeatureNominal id="F_BASE">
      <Name>PrimaryBasePlaneA</Name>
      <Location>0 0 0</Location>
      <Normal>0 0 1</Normal>
      <StepEntityId>#101</StepEntityId>
      <ProbingPoints>6</ProbingPoints>
    </PlaneFeatureNominal>
    <CylinderFeatureNominal id="F_BORE">
      <Name>CenterCoolingBoreB</Name>
      <Diameter>12.000</Diameter>
      <Location>24 0 15</Location>
      <AxisVector>0 0 1</AxisVector>
      <StepEntityId>#108</StepEntityId>
      <ProbingPoints>8</ProbingPoints>
    </CylinderFeatureNominal>
  </FeatureNominals>
  <CharacteristicNominals>
    <PositionCharacteristicNominal id="C_POS" balloonNumber="1">
      <Name>CoolingBore_TruePosition</Name>
      <ToleranceValue>0.050</ToleranceValue>
      <DiametricalZone>true</DiametricalZone>
      <MaterialCondition>MMC</MaterialCondition>
      <DatumReferenceFrame>
        <DatumReference precedence="1"><DatumLabel>A</DatumLabel></DatumReference>
        <DatumReference precedence="2"><DatumLabel>B</DatumLabel><MaterialCondition>MMC</MaterialCondition></DatumReference>
      </DatumReferenceFrame>
      <FeatureNominalIds><Id>F_BORE</Id></FeatureNominalIds>
      <MeasurementDeviceId>CMM_01</MeasurementDeviceId>
    </PositionCharacteristicNominal>
  </CharacteristicNominals>
  <MeasurementResources>
    <MeasurementDevice id="CMM_01" deviceType="CMM">
      <Name>Hexagon_Global_S</Name>
      <CalibrationUncertainty>0.0018</CalibrationUncertainty>
    </MeasurementDevice>
  </MeasurementResources>
  <Results>
    <GeometricCharacteristicActual id="ACT_1" characteristicNominalId="C_POS" partSerialNumber="SN-001">
      <MeasuredValue>0.038</MeasuredValue>
      <ActualFeatureSize>12.012</ActualFeatureSize>
      <Status>PASS</Status>
    </GeometricCharacteristicActual>
  </Results>
</QIFDocument>
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
  },
  {
    id: "oscal",
    name: "NIST OSCAL 1.1",
    tier: "pre-alpha",
    ext: "oscal.json",
    extensions: [".oscal", ".oscal.json", ".oscal.yaml", ".oscal.yml", ".oscal.xml"],
    family: "xml",
    defaultCode: `{
  "system-security-plan": {
    "uuid": "770e8400-e29b-41d4-a716-446655440000",
    "metadata": {
      "title": "Smart Manufacturing Workcell OT SSP",
      "version": "1.0.0",
      "oscal-version": "1.1.2"
    },
    "import-profile": {
      "href": "builtin://nist-sp-800-82-r3-ot"
    },
    "system-characteristics": {
      "system-name": "SmartFactoryWorkcell_OT",
      "security-sensitivity-level": "high"
    },
    "system-implementation": {
      "components": [
        {
          "uuid": "11111111-e29b-41d4-a716-446655440001",
          "title": "SafetyCellControllerPLC",
          "type": "plc",
          "status": "operational"
        },
        {
          "uuid": "22222222-e29b-41d4-a716-446655440002",
          "title": "IndustrialDmzFirewall",
          "type": "interconnection",
          "status": "operational"
        }
      ]
    },
    "control-implementation": {
      "implemented-requirements": [
        {
          "uuid": "55555555-e29b-41d4-a716-446655440011",
          "control-id": "sc-7",
          "by-components": [
            {
              "uuid": "66666666-e29b-41d4-a716-446655440101",
              "component-uuid": "11111111-e29b-41d4-a716-446655440001",
              "description": "Enforces Purdue Level 3.5 DMZ segmentation."
            }
          ]
        }
      ]
    }
  }
}
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: false,
  },
  {
    id: "automationml",
    name: "AutomationML-compat (IEC 62714)",
    tier: "pre-alpha",
    ext: "aml",
    extensions: [".aml", ".caex"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="utf-8"?>
<CAEXFile FileName="RoboticAssemblyWorkcell.aml" SchemaVersion="3.0">
  <InstanceHierarchy Name="SmartAssemblyWorkcell">
    <InternalElement Name="WeldRobot_6DOF" ID="rob-01" PPRCategory="Resource">
      <Attribute Name="Frame">
        <Attribute Name="x"><Value>1.2</Value></Attribute>
        <Attribute Name="y"><Value>0.8</Value></Attribute>
        <Attribute Name="z"><Value>0.0</Value></Attribute>
      </Attribute>
      <ExternalInterface Name="enableIn" ID="rob-en" RefBaseClassPath="AutomationMLInterfaceClassLib/AutomationMLBaseInterface/SignalInterface" Direction="In" DataType="BOOL" />
    </InternalElement>
    <InternalElement Name="CellSafetyPLC" ID="plc-01" PPRCategory="Resource">
      <ExternalInterface Name="enableOut" ID="plc-en" RefBaseClassPath="AutomationMLInterfaceClassLib/AutomationMLBaseInterface/SignalInterface" Direction="Out" DataType="BOOL" />
      <InternalLink Name="EnableLink" RefPartnerSideA="plc-01:enableOut" RefPartnerSideB="rob-01:enableIn" />
    </InternalElement>
  </InstanceHierarchy>
</CAEXFile>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "three-mf",
    name: "3MF (ISO/IEC 25422)",
    tier: "pre-alpha",
    ext: "3mf",
    extensions: [".3mf", ".3mf.xml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="Title">Titanium Craniotomy Surgical Guide</metadata>
  <resources>
    <object id="1" name="SurgicalGuide" type="model">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0" />
          <vertex x="32" y="0" z="0" />
          <vertex x="0" y="32" z="0" />
          <vertex x="0" y="0" z="8" />
        </vertices>
        <triangles>
          <triangle v1="0" v2="2" v3="1" />
          <triangle v1="0" v2="1" v3="3" />
          <triangle v1="1" v2="2" v3="3" />
          <triangle v1="2" v2="0" v3="3" />
        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1" />
  </build>
</model>
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
  },
  {
    id: "gproms",
    name: "gPROMS / PML-compat",
    tier: "pre-alpha",
    ext: "gproms",
    extensions: [".gproms", ".gPJ"],
    family: "modelica",
    defaultCode: `MODEL JacketedCSTR
  PARAMETER
    V_reactor AS REAL DEFAULT 2.5 ;
    k0        AS REAL DEFAULT 1200.0 ;
  VARIABLE
    C_A       AS Concentration ;
    T_react   AS Temperature ;
  EQUATION
    V_reactor * $C_A = 1.0 * (2.0 - C_A) - V_reactor * k0 * C_A ;
    $T_react = 0.05 * (310.0 - T_react) ;
END
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "cantera",
    name: "Cantera Kinetics",
    tier: "alpha",
    ext: "cti.yaml",
    extensions: [".cti", ".cti.yaml", ".cantera.yaml"],
    family: "ini",
    defaultCode: `phases:
  - name: h2_air_mix
    thermo: ideal-gas
    elements: [H, O, N]
    species: [H2, O2, H2O, OH, H, O, N2]
    kinetics: gas
    state:
      T: 1100.0
      P: 101325.0
reactions:
  - equation: H + O2 <=> O + OH
    rate-constant: {A: 3.55e+15, b: -0.41, Ea: 16600.0}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "phreeqc",
    name: "USGS PHREEQC",
    tier: "pre-alpha",
    ext: "pqi",
    extensions: [".pqi", ".phrq", ".phreeqc"],
    family: "ini",
    defaultCode: `TITLE Calcite Dissolution & Acid Mine Drainage Neutralization
SOLUTION 1 Acidic Drainage Feed
  temp      25.0
  pH        3.8
  pe        8.5
  units     mmol/kgw
  Ca        0.5
  S(6)      12.0
EQUILIBRIUM_PHASES 1
  Calcite   0.0   10.0
END
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "smiles",
    name: "SMILES / OpenSMILES",
    tier: "alpha",
    ext: "smi",
    extensions: [".smi", ".smiles", ".ism"],
    family: "csv",
    defaultCode: `# SMILES_STRING\tCOMPOUND_ID\tMW_G_MOL\tLOGP
CC(=O)Oc1ccccc1C(=O)O\tAspirin_ASA\t180.16\t1.19
CC(=O)Nc1ccc(O)cc1\tAcetaminophen_APAP\t151.16\t0.46
CC(C)Cc1ccc(cc1)[C@@H](C)C(=O)O\tS_Ibuprofen\t206.28\t3.97
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
  },
  {
    id: "antimony",
    name: "Antimony",
    tier: "pre-alpha",
    ext: "ant",
    extensions: [".ant", ".antimony"],
    family: "modelica",
    defaultCode: `model Repressilator()
  compartment cell = 1.0;
  species m_lacI in cell, m_tetR in cell, m_cI in cell;
  J_tx1: -> m_lacI; alpha / (1 + (m_cI / K_d)^n);
  J_deg1: m_lacI -> ; k_dm * m_lacI;
  m_lacI = 2.0; m_tetR = 0.1; m_cI = 0.1;
  alpha = 216.0; K_d = 40.0; n = 2.0; k_dm = 0.2;
end
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "bngl",
    name: "BioNetGen (BNGL)",
    tier: "pre-alpha",
    ext: "bngl",
    extensions: [".bngl"],
    family: "ini",
    defaultCode: `begin model
begin parameters
  kp_bind  0.01
  km_bind  0.10
end parameters
begin molecule types
  EGF(r)
  EGFR(l,d,Y~U~P)
end molecule types
begin seed species
  EGF(r)             120.0
  EGFR(l,d,Y~U)      100.0
end seed species
begin reaction rules
  R1_LigandBind: EGF(r) + EGFR(l,d) <-> EGF(r!1).EGFR(l!1,d) kp_bind, km_bind
end reaction rules
end model
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "cellml",
    name: "CellML 2.0",
    tier: "pre-alpha",
    ext: "cellml",
    extensions: [".cellml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<model xmlns="http://www.cellml.org/cellml/2.0#" name="HodgkinHuxleySquidAxon">
  <component name="membrane">
    <variable name="t" units="ms" interface="public" />
    <variable name="V" units="mV" initial_value="-65.0" interface="public" />
    <variable name="C_m" units="uF_per_cm2" initial_value="1.0" />
    <variable name="I_stim" units="uA_per_cm2" initial_value="10.0" />
  </component>
</model>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "sedml",
    name: "SED-ML (L1V4)",
    tier: "pre-alpha",
    ext: "sedml",
    extensions: [".sedml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<sedML xmlns="http://sed-ml.org/sed-ml/level1/version4" level="1" version="4">
  <listOfModels>
    <model id="model_glycolysis" language="urn:sedml:language:sbml" source="glycolysis_core.sbml" />
  </listOfModels>
  <listOfSimulations>
    <uniformTimeCourse id="sim_timecourse" initialTime="0.0" outputStartTime="0.0" outputEndTime="20.0" numberOfSteps="400">
      <algorithm kisaoID="KISAO:0000019" />
    </uniformTimeCourse>
  </listOfSimulations>
</sedML>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "sbol",
    name: "SBOL 3.1",
    tier: "pre-alpha",
    ext: "sbol",
    extensions: [".sbol", ".sbol3"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#">
  <sbol:Component rdf:about="https://modelscript.org/sbol/ToggleSwitchCassette">
    <sbol:displayId>ToggleSwitchCassette</sbol:displayId>
    <sbol:type rdf:resource="https://identifiers.org/SBO:0000251" />
    <sbol:role rdf:resource="http://identifiers.org/so/SO:0000704" />
  </sbol:Component>
</rdf:RDF>
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: false,
  },
  {
    id: "genbank",
    name: "GenBank / INSDC",
    tier: "pre-alpha",
    ext: "gb",
    extensions: [".gb", ".gbk", ".genbank"],
    family: "ini",
    defaultCode: `LOCUS       pUC19_Vector              180 bp ds-DNA     circular SYN 14-APR-2026
DEFINITION  Cloning vector pUC19 annotated origin and AmpR cassette.
ACCESSION   MSX_PUC19
FEATURES             Location/Qualifiers
     rep_origin      1..60
                     /label="pMB1_ori"
     CDS             61..180
                     /gene="bla"
ORIGIN
        1 tcgcgcgttt cggtgatgac ggtgaaaacc tctgacacat gcagctcccg gagacggtca
       61 cagcttgtct gtaagcggat gccgggagca gacaagcccg tcagggcgcg tcagcgggtg
      121 ttggcgggtg tcggggctgg cttaactatg cggcatcaga gcagattgta ctgagagtgc
//
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: false,
  },
  {
    id: "pdb",
    name: "PDB / mmCIF",
    tier: "pre-alpha",
    ext: "pdb",
    extensions: [".pdb", ".ent", ".cif", ".mmcif"],
    family: "csv",
    defaultCode: `HEADER    ANTIMICROBIAL PEPTIDE                   14-APR-26   1MSX
TITLE     ALPHA-HELICAL ANTIMICROBIAL PEPTIDE BACKBONE
HELIX    1  H1 ALA A    1  ALA A    3  1                                   3
ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00 12.40           N
ATOM      2  CA  ALA A   1      11.639   6.071  -5.147  1.00 11.80           C
ATOM      3  C   ALA A   1      13.135   5.826  -5.161  1.00 11.50           C
ATOM      4  O   ALA A   1      13.663   5.024  -5.932  1.00 12.10           O
END
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
  },
  {
    id: "nmtran",
    name: "NMTRAN / NONMEM-compat",
    tier: "alpha",
    ext: "ctl",
    extensions: [".ctl", ".mod", ".nmtran"],
    family: "ini",
    defaultCode: `$PROBLEM Two-Compartment Oral & IV Population PK Model
$INPUT ID TIME AMT DV CMT EVID MDV WT
$DATA oral_pk_study.csv IGNORE=@
$SUBROUTINES ADVAN4 TRANS4
$PK
  CL = THETA(1) * EXP(ETA(1))
  V2 = THETA(2) * EXP(ETA(2))
  Q  = THETA(3)
  V3 = THETA(4)
  KA = THETA(5)
$THETA
  (0.1, 4.5, 25.0) ; POP_CL [L/h]
  (1.0, 28.0, 120.0) ; POP_V2 [L]
$OMEGA 0.09 0.06
$SIGMA 0.04
$ESTIMATION METHOD=1 INTERACTION MAXEVAL=9999
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: false,
  },
  {
    id: "opensim",
    name: "OpenSim 4.x",
    tier: "pre-alpha",
    ext: "osim",
    extensions: [".osim"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8" ?>
<OpenSimDocument Version="40000">
  <Model name="Arm26_ElbowFlexion">
    <gravity>0 -9.80665 0</gravity>
    <BodySet>
      <objects>
        <Body name="humerus"><mass>1.864</mass></Body>
        <Body name="radius_ulna"><mass>1.534</mass></Body>
      </objects>
    </BodySet>
  </Model>
</OpenSimDocument>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "febio",
    name: "FEBio 4.0",
    tier: "pre-alpha",
    ext: "feb",
    extensions: [".feb"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="ISO-8859-1"?>
<febio_spec version="4.0">
  <Module type="solid" />
  <Control>
    <analysis>STATIC</analysis>
    <time_steps>20</time_steps>
    <step_size>0.05</step_size>
  </Control>
  <Material>
    <material id="1" name="ArterialMedia" type="Mooney-Rivlin">
      <density>1060.0</density>
      <c1>32.0</c1>
      <c2>8.5</c2>
      <k>1500.0</k>
    </material>
  </Material>
</febio_spec>
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "dicom-rt",
    name: "DICOM-RT Plan",
    tier: "pre-alpha",
    ext: "dcm.json",
    extensions: [".dcm.json", ".rtplan", ".dicom-rt"],
    family: "xml",
    defaultCode: `{
  "Modality": "RTPLAN",
  "RTPlanLabel": "PROSTATE_7F_IMRT_78GY",
  "PrescriptionDescription": "78.0 Gy in 39 fractions to PTV_7800",
  "FractionGroupSequence": [
    {
      "FractionGroupNumber": 1,
      "NumberOfFractionsPlanned": 39,
      "TargetPrescriptionDoseGy": 78.0,
      "RadiobiologyAlphaBetaGy": 10.0
    }
  ]
}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "nifti",
    name: "NIfTI-1 / NIfTI-2",
    tier: "pre-alpha",
    ext: "nii.json",
    extensions: [".nii.json", ".nifti"],
    family: "xml",
    defaultCode: `{
  "nifti_version": 1,
  "magic": "n+1",
  "descrip": "MNI152 T1w 1mm Isotropic Structural Brain Volume",
  "dim": [3, 182, 218, 182, 1, 1, 1, 1],
  "pixdim": [1.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0],
  "datatype": "INT16",
  "qform_code": 4,
  "sform_code": 4,
  "srow_x": [-1.0, 0.0, 0.0, 90.0],
  "srow_y": [0.0, 1.0, 0.0, -126.0],
  "srow_z": [0.0, 0.0, 1.0, -72.0]
}
`,
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
  },
  {
    id: "topas",
    name: "TOPAS / Geant4 MC",
    tier: "pre-alpha",
    ext: "topas",
    extensions: [".topas", ".tps"],
    family: "ini",
    defaultCode: `# TOPAS Clinical Proton Pencil-Beam Bragg Peak in Water Phantom
s:Ge/World/Material  = "Air"
d:Ge/World/HLX       = 50.0 cm
s:Ge/WaterPhantom/Type     = "TsBox"
s:Ge/WaterPhantom/Parent   = "World"
s:Ge/WaterPhantom/Material = "G4_WATER"
d:Ge/WaterPhantom/HLZ      = 15.0 cm
s:So/ProtonPencil/BeamParticle = "proton"
d:So/ProtonPencil/BeamEnergy   = 150.0 MeV
i:So/ProtonPencil/NumberOfHistoriesInRun = 50000
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "igtl",
    name: "OpenIGTLink v3",
    tier: "pre-alpha",
    ext: "igtl.json",
    extensions: [".igtl", ".igtl.json"],
    family: "xml",
    defaultCode: `{
  "protocolVersion": "3.0",
  "sessionName": "Stereotactic_Cranial_Biopsy_Navigation",
  "coordinateFrames": [
    { "id": "World", "type": "RAS" },
    { "id": "OpticalTrackerBase", "parent": "World" },
    { "id": "BiopsyNeedleTip", "parent": "OpticalTrackerBase" }
  ],
  "safetyInterlocks": {
    "maxTrackingLatencyMs": 20.0,
    "maxAllowedFreMm": 1.5,
    "haltRobotOnLineOfSightLoss": true
  }
}
`,
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
  },
  {
    id: "gtfs",
    name: "GTFS Transit",
    tier: "pre-alpha",
    ext: "gtfs",
    extensions: [".gtfs", ".txt"],
    family: "csv",
    defaultCode: `route_id,agency_id,route_short_name,route_long_name,route_type
R1,METRO,1,Red Line Express,1
R2,METRO,2,Blue Line Crosstown,3
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "pslf",
    name: "PSLF-compat",
    tier: "alpha",
    ext: "epc",
    extensions: [".epc", ".dyd"],
    family: "spice",
    defaultCode: `title
PSLF 3-Bus Sample System
bus data
1 "BUS_1" 230.0 "Area1" 1 1.02 0.0
2 "BUS_2" 230.0 "Area1" 2 1.01 -1.2
3 "BUS_3" 230.0 "Area1" 0 1.00 -2.5
branch data
1 2 "1" 1 0.01 0.05 0.02 200.0
1 3 "1" 1 0.015 0.08 0.03 200.0
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cgmes",
    name: "CIM / CGMES",
    tier: "alpha",
    ext: "cgmes",
    extensions: [".cgmes", ".xml", ".rdf"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#">
  <cim:BaseVoltage rdf:ID="_BV_110">
    <cim:BaseVoltage.nominalVoltage>110</cim:BaseVoltage.nominalVoltage>
  </cim:BaseVoltage>
  <cim:Substation rdf:ID="_SUB_1">
    <cim:IdentifiedObject.name>Substation_Alpha</cim:IdentifiedObject.name>
  </cim:Substation>
</rdf:RDF>
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ocpp",
    name: "OCPP EV Charging",
    tier: "pre-alpha",
    ext: "ocpp",
    extensions: [".ocpp", ".ocpp.json"],
    family: "xml",
    defaultCode: `{
  "protocol": "OCPP 2.0.1",
  "stationId": "EVSE_001",
  "messageType": "BootNotificationRequest",
  "chargingStation": {
    "model": "FastCharger-350kW",
    "vendorName": "GridCharge"
  },
  "reason": "PowerUp"
}
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "openadr",
    name: "OpenADR Demand Response",
    tier: "pre-alpha",
    ext: "oadr",
    extensions: [".oadr", ".openadr.xml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<oadrPayload xmlns="http://openadr.org/oadr-2.0b/2012/07">
  <oadrSignedObject>
    <oadrDistributeEvent>
      <vtnID>VTN_GRID_01</vtnID>
      <oadrEvent>
        <eiEvent>
          <eventDescriptor>
            <eventID>DR_PEAK_SHAVE_01</eventID>
            <eventStatus>active</eventStatus>
          </eventDescriptor>
        </eiEvent>
      </oadrEvent>
    </oadrDistributeEvent>
  </oadrSignedObject>
</oadrPayload>
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "tough",
    name: "LBNL TOUGH Subsurface",
    tier: "alpha",
    ext: "tgh",
    extensions: [".tgh", ".tough"],
    family: "ini",
    defaultCode: `TOUGH2 1D Geothermal Reservoir Simulation
ROCKS----1----*----2----*----3----*----4----*----5----*----6----*----7----*----8
SAND1    2      2600.     0.20  1.0e-13  1.0e-13  1.0e-13     2.51     1000.
PARAM----1----*----2----*----3----*----4----*----5----*----6----*----7----*----8
    2 1000   1000000 0000000000000000000000000
ENDCY
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "matpower",
    name: "MATPOWER OPF",
    tier: "pre-alpha",
    ext: "m",
    extensions: [".m"],
    family: "c",
    defaultCode: `function mpc = case3_sample
mpc.version = '2';
mpc.baseMVA = 100;
mpc.bus = [
  1 3 0   0  0 0 1 1.02 0  230 1 1.05 0.95;
  2 2 0   0  0 0 1 1.01 0  230 1 1.05 0.95;
  3 1 80  25 0 0 1 1.00 0  230 1 1.05 0.95;
];
mpc.gen = [
  1 70 0 50 -50 1.02 100 1 150 10;
  2 30 0 40 -40 1.01 100 1 100 10;
];
mpc.branch = [
  1 2 0.01 0.05 0.02 200 200 200 0 0 1 -360 360;
  2 3 0.01 0.06 0.02 200 200 200 0 0 1 -360 360;
];
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "scl",
    name: "IEC 61850 SCL",
    tier: "alpha",
    ext: "scd",
    extensions: [".scd", ".icd", ".cid"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<SCL xmlns="http://www.iec.ch/61850/2003/SCL" version="2007" revision="B">
  <Header id="Substation_Alpha_SCD" version="1" revision="0"/>
  <Substation name="Substation_1">
    <VoltageLevel name="110kV">
      <Bay name="Feeder_Bay_1"/>
    </VoltageLevel>
  </Substation>
  <IED name="Relay_PROT_1"/>
</SCL>
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "atp",
    name: "ATP-EMTP",
    tier: "alpha",
    ext: "atp",
    extensions: [".atp"],
    family: "spice",
    defaultCode: `BEGIN NEW DATA CASE
C ATP-EMTP Switching Transient Sample
   1.0E-6   0.05
/BRANCH
  BUS1  BUS2            0.5    15.0    0.01
/SWITCH
  BUS2  LOAD            0.01   0.05
/SOURCE
14BUS1                  169.7E3  60.0
BLANK CARD ENDING CASE
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "dnp3",
    name: "IEEE 1815 / DNP3",
    tier: "pre-alpha",
    ext: "dnp3",
    extensions: [".dnp3"],
    family: "ini",
    defaultCode: `[DNP3_OUTSTATION]
masterAddress = 1
outstationAddress = 10
port = 20000

[POINTS]
BI_0 = "Breaker_1_Closed", class=1
AI_0 = "Bus_1_Voltage_kV", class=2, deadband=0.5
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "oneliner",
    name: "OneLiner / CAPE-compat",
    tier: "alpha",
    ext: "olx",
    extensions: [".olx", ".dxt"],
    family: "ini",
    defaultCode: `[ASPEN_ONELINER]
SystemMVA = 100.0
FrequencyHz = 60.0

[BUS]
1, "BUS_HV_230", 230.0
2, "BUS_LV_69", 69.0

[TRANSFORMER]
"T1", 1, 2, 100.0, X1=0.08, X0=0.07
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "sel",
    name: "SEL-compat Relay Settings",
    tier: "alpha",
    ext: "rdb",
    extensions: [".rdb", ".txt"],
    family: "ini",
    defaultCode: `[SEL-421 PROTECTION SETTINGS]
RID = "FEEDER_1_LINE_PROT"
CTR = 240
PTR = 2000
E21P = 2
Z1MAG = 4.50
Z1ANG = 82.5
50P1P = 12.0
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "optical",
    name: "OpenROADM & OTDR (.sor)",
    tier: "pre-alpha",
    ext: "sor",
    extensions: [".sor", ".opt"],
    family: "ini",
    defaultCode: `[OTDR_TRACE]
wavelength_nm = 1550
pulse_width_ns = 100
fiber_length_km = 42.5
attenuation_db_per_km = 0.19
events = [
  { distance_km: 12.4, splice_loss_db: 0.08 },
  { distance_km: 28.1, splice_loss_db: 0.11 }
]
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ran",
    name: "NSMA WG16 & RAN Antenna",
    tier: "pre-alpha",
    ext: "adf",
    extensions: [".adf", ".pat", ".msi"],
    family: "ini",
    defaultCode: `REVNUM:,NSMA WG16.99.050
ANTMAN:,ModelScript RF
MODNUM:,NR_3500_64T64R
LOWFRQ:,3300
HGHFRQ:,3800
GAIN:,18.5 dBi
HWIDTH:,65
VWIDTH:,12
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "fiber",
    name: "TIA-598-D Outside Plant",
    tier: "beta",
    ext: "geojson",
    extensions: [".geojson", ".kml"],
    family: "xml",
    defaultCode: `{
  "type": "FeatureCollection",
  "features": [
    {
      "type": "Feature",
      "properties": { "id": "DUCT_01", "fiberCount": 144, "standard": "TIA-598-D" },
      "geometry": { "type": "LineString", "coordinates": [[-73.985, 40.748], [-73.978, 40.754]] }
    }
  ]
}
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "hec-ras",
    name: "USACE HEC-RAS",
    tier: "pre-alpha",
    ext: "g01",
    extensions: [".g01", ".prj"],
    family: "ini",
    defaultCode: `Geom Title=River_Reach_1D
Program Version=6.41
River Reach=ClearCreek      ,UpperReach
XS GIS Cut Line=2
  0.0  100.0
  50.0 95.0
  100.0 100.0
Manning's n=0.035,0.030,0.035
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "modflow",
    name: "USGS MODFLOW",
    tier: "pre-alpha",
    ext: "dis",
    extensions: [".dis", ".nam"],
    family: "ini",
    defaultCode: `# MODFLOW 6 Discretization (DIS)
BEGIN OPTIONS
  LENGTH_UNITS METERS
END OPTIONS

BEGIN DIMENSIONS
  NLAY 1
  NROW 10
  NCOL 10
END DIMENSIONS

BEGIN GRIDDATA
  DELR CONSTANT 100.0
  DELC CONSTANT 100.0
  TOP CONSTANT 50.0
  BOTM CONSTANT 0.0
END GRIDDATA
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "landgem",
    name: "EPA LandGEM",
    tier: "pre-alpha",
    ext: "landgem",
    extensions: [".landgem"],
    family: "ini",
    defaultCode: `[LANDGEM_MODEL]
LandfillName = Regional_MSW_Cell_1
OpenYear = 2005
ClosureYear = 2025
MethaneGenerationRate_k = 0.05
PotentialMethaneCapacity_L0 = 170
NMOC_Concentration_ppmv = 4000
MethaneContent_pct = 50
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "hec-hms",
    name: "USACE HEC-HMS",
    tier: "alpha",
    ext: "basin",
    extensions: [".basin"],
    family: "ini",
    defaultCode: `Basin: Watershed_North
     Last Modified Date: 16 November 2026
End:

Subbasin: Upper_Basin
     Area: 42.5
     LossRate: SCS
     Curve Number: 72
     Transform: SCS
     Lag: 120
End:
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "waterml",
    name: "OGC WaterML 2.0",
    tier: "alpha",
    ext: "waterml",
    extensions: [".waterml", ".xml"],
    family: "xml",
    defaultCode: `<?xml version="1.0" encoding="UTF-8"?>
<wml2:Collection xmlns:wml2="http://www.opengis.net/waterml/2.0">
  <wml2:observationMember>
    <wml2:MeasurementTimeseries>
      <wml2:point>
        <wml2:MeasurementTVP>
          <wml2:time>2026-11-16T12:00:00Z</wml2:time>
          <wml2:value>14.2</wml2:value>
        </wml2:MeasurementTVP>
      </wml2:point>
    </wml2:MeasurementTimeseries>
  </wml2:observationMember>
</wml2:Collection>
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "asm",
    name: "IWA Activated Sludge Models",
    tier: "alpha",
    ext: "asm",
    extensions: [".asm"],
    family: "ini",
    defaultCode: `model ASM1_Aeration_Basin
# State variables (g COD/m3, g N/m3)
S_I = 30.0
S_S = 69.5
X_BH = 28.2
S_O = 2.0
S_NH = 31.6
mu_H = 6.0
K_S = 20.0
Y_H = 0.67
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mlxtran",
    name: "MLXTRAN / Monolix-compat",
    tier: "alpha",
    ext: "mlxtran",
    extensions: [".mlxtran"],
    family: "ini",
    defaultCode: `[LONGITUDINAL]
input = {ka, V, Cl}

EQUATION:
Cc = pkmodel(ka, V, Cl)

OUTPUT:
output = Cc
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "nmodl",
    name: "NMODL (NEURON)",
    tier: "alpha",
    ext: "mod",
    extensions: [".mod", ".nmodl"],
    family: "c",
    defaultCode: `TITLE Hodgkin-Huxley Sodium Channel
NEURON {
  SUFFIX hh_na
  USEION na READ ena WRITE ina
  RANGE gnabar, ina
}
PARAMETER {
  gnabar = 0.12 (S/cm2)
}
STATE { m h }
BREAKPOINT {
  SOLVE states METHOD cnexp
  ina = gnabar * m*m*m*h * (v - ena)
}
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "acsl",
    name: "ACSL",
    tier: "beta",
    ext: "csl",
    extensions: [".csl"],
    family: "plaintext",
    defaultCode:
      "PROGRAM SPRING_MASS\n  ! Classic damped harmonic oscillator in ACSL\n  INITIAL\n    CONSTANT k = 4.0, c = 0.2, m = 1.0\n    CONSTANT x0 = 1.0, v0 = 0.0\n    INTEGER npts = 100\n    LOGICAL active = .TRUE.\n    ARRAY gains(3) = 1.0, 2.0, 3.0\n    TABLE ftab, 1, 3 / 0.0, 1.0, 2.0, 0.0, 1.0, 4.0 /\n    CINTERVAL cint = 0.05\n    MAXTERVAL maxt = 0.01\n    ALGORITHM ialg = 5\n  END\n\n  DYNAMIC\n    DERIVATIVE\n      DERIVT = a\n      a = (-k * x - c * v) / m\n      v = INTEG(a, v0)\n      x = INTEG(v, x0)\n      PROCEDURAL(energy = x, v)\n        energy = 0.5 * m * v**2 + 0.5 * k * x**2\n      END\n      SCHEDULE sample_ev .AT. 1.0\n    END\n\n    DISCRETE sample_ev\n      INTERVAL dt = 0.5\n      sampled_x = x\n    END\n\n    TERMT(t .GE. 5.0, 'Simulation complete')\n  END\n\n  TERMINAL\n    final_e = 0.5 * k * x**2\n  END\nEND",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "apdl",
    name: "APDL-compat",
    tier: "beta",
    ext: "apdl",
    extensions: [".apdl"],
    family: "plaintext",
    defaultCode:
      "! Cantilever beam model\n/TITLE, Cantilever Beam Test\n/UNITS, SI\n/PREP7\nET, 1, BEAM188 ! 3D beam element\nMP, EX, 1, 210e9 $ MP, PRXY, 1, 0.3\nSECTYPE, 1, BEAM, RECT\nSECDATA, 0.05, 0.10\nK, 1, 0, 0, 0\nK, 2, 2.0, 0, 0\nL, 1, 2\nESIZE, , 4\nLMESH, ALL\nFINISH\n/SOLU\nANTYPE, STATIC\nD, 1, ALL, 0\nF, 5, FY, -1000\nSOLVE\nFINISH\n/POST1\nPRNSOL, U, COMP\nFINISH",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "apt",
    name: "APT",
    tier: "beta",
    ext: "apt",
    extensions: [".apt"],
    family: "plaintext",
    defaultCode: `PARTNO/SENSOR_HOUSING_MULTIPASS
MACHIN/MILL, 1
UNITS/MM
$$ Roughing pass with 12mm endmill
CUTTER/12.0
SPINDL/4200, CLW
FEDRAT/650.0
FROM/0.0, 0.0, 35.0
RAPID
GOTO/12.0, 12.0, 10.0
GOTO/12.0, 12.0, -5.0
GOTO/88.0, 12.0, -5.0
GOTO/88.0, 68.0, -5.0
GOTO/12.0, 68.0, -5.0
GOTO/12.0, 12.0, -5.0
GOTO/24.0, 24.0, -5.0
GOTO/76.0, 24.0, -5.0
GOTO/76.0, 56.0, -5.0
GOTO/24.0, 56.0, -5.0
GOTO/24.0, 24.0, -5.0
GODLTA/0.0, 0.0, -4.5
GOTO/76.0, 24.0, -9.5
GOTO/76.0, 56.0, -9.5
GOTO/24.0, 56.0, -9.5
GOTO/24.0, 24.0, -9.5
GOTO/36.0, 40.0, -9.5
GOTO/64.0, 40.0, -9.5
RAPID
GOTO/64.0, 40.0, 20.0
$$ Bullnose finishing contour pass
CUTTER/6.0, 0.5
SPINDL/7800, CLW
FEDRAT/480.0
RAPID
GOTO/8.0, 8.0, 10.0
GOTO/8.0, 8.0, -6.0
GOTO/92.0, 8.0, -6.0
GOTO/92.0, 72.0, -6.0
GOTO/8.0, 72.0, -6.0
GOTO/8.0, 8.0, -6.0
RAPID
GOTO/0.0, 0.0, 35.0
FINI`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "arinc429",
    name: "ARINC 429",
    tier: "beta",
    ext: "a429",
    extensions: [".a429"],
    family: "plaintext",
    defaultCode: "BUS BAD_BUS\nRATE TURBO\nFRAME 0.1 WORD NOTHEX\nUNKNOWN_DIRECTIVE 123",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "asn1",
    name: "ASN.1",
    tier: "beta",
    ext: "asn",
    extensions: [".asn"],
    family: "plaintext",
    defaultCode:
      "-- RFC 1157 inspired SNMPv1 subset\nSNMPv1-Demo { iso(1) org(3) dod(6) internet(1) mgmt(2) }\nDEFINITIONS IMPLICIT TAGS ::= BEGIN\n\nEXPORTS Message, PDUs;\nIMPORTS ObjectName FROM RFC1155-SMI;\n\nMessage ::= SEQUENCE {\n  version INTEGER { version-1(0) },\n  community OCTET STRING (SIZE (1..64)),\n  data PDUs\n}\n\nPDUs ::= CHOICE {\n  get-request [0] GetRequest-PDU,\n  get-response [2] GetResponse-PDU\n}\n\nGetRequest-PDU ::= SEQUENCE {\n  request-id INTEGER (-2147483648..2147483647),\n  error-status ENUMERATED { noError(0), tooBig(1), noSuchName(2) },\n  error-index INTEGER (0..255) DEFAULT 0,\n  variable-bindings SEQUENCE (SIZE (0..16)) OF VarBind OPTIONAL\n}\n\nGetResponse-PDU ::= GetRequest-PDU\n\nVarBind ::= SEQUENCE {\n  name OBJECT IDENTIFIER,\n  value UTF8String\n}\n\nrsaEncryption OBJECT IDENTIFIER ::= { 1 2 840 113549 1 1 1 }\n\nEND",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "atopile",
    name: "ATOPILE",
    tier: "beta",
    ext: "ato",
    extensions: [".ato"],
    family: "plaintext",
    defaultCode: RETRO64_ATOPILE_CODE,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "bufr",
    name: "WMO BUFR",
    tier: "beta",
    ext: "bufr",
    extensions: [".bufr"],
    family: "plaintext",
    defaultCode:
      "# WMO BUFR Edition 4 SYNOP Surface Report\nBUFR EDITION 4 NAME OAKLAND_SYNOP\nSECTION 0\n  LENGTH = 0\nSECTION 1\n  MASTER_TABLE = 0\n  CENTRE = 7\n  SUBCENTRE = 0\n  CATEGORY = 0\n  VERSION = 38\n  YEAR = 2026\n  MONTH = 6\n  DAY = 15\n  HOUR = 12\n  MINUTE = 0\n  SECOND = 0\nSECTION 3\n  SUBSETS = 1\n  OBSERVED = true\n  COMPRESSED = false\n  DESCRIPTORS:\n    3-07-080\nSECTION 4\n  SUBSET 1:\n    0-01-001 = 72\n    0-01-002 = 493\n    0-04-001 = 2026\n    0-04-002 = 6\n    0-04-003 = 15\n    0-04-004 = 12\n    0-04-005 = 0\n    0-05-001 = 37.75000\n    0-06-001 = -122.22000\n    0-07-001 = 3\n    0-10-004 = 101320\n    0-10-051 = 101350\n    0-12-101 = 291.15\n    0-12-103 = 285.15\n    0-13-003 = 68\n    0-11-001 = 270\n    0-11-002 = 6.5\n    0-13-011 = 0.0\nSECTION 5\n7777",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "c37118",
    name: "C37118",
    tier: "pre-alpha",
    ext: "c37118",
    extensions: [".c37118"],
    family: "plaintext",
    defaultCode:
      "pmu Sub_East_PMU idcode=101 fnom=60 rate=30\nphasor VA_1 V format=polar scale=1.0 mag=138000 ang=0.0\nphasor IA_1 I format=polar scale=1.0 mag=420 ang=-12.5\nanalog P_MW units=MW scale=1.0 init=100.4\ndigital BRK_52A\nframe 2026-11-17T20:00:00.000Z 60.002 -0.01",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cea",
    name: "NASA CEA",
    tier: "beta",
    ext: "cea",
    extensions: [".cea"],
    family: "plaintext",
    defaultCode:
      "# SSME-class LOX/LH2 rocket deck\n! NASA RP-1311 reference example\nproblem case=SSME_LOX_LH2 rocket equilibrium\n  p,bar=200 o/f=6.0 supar=77.5\nreactants\n  fuel=H2(L) wt%=100 t(k)=20.27\n  oxid=O2(L) wt%=100 t(k)=90.17\noutput siunits short trace=1e-5\nend",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "chemkin",
    name: "CHEMKIN-compat",
    tier: "beta",
    ext: "inp",
    extensions: [".inp"],
    family: "plaintext",
    defaultCode:
      "! Sandia CHEMKIN H2/O2 sample mechanism\nELEMENTS\n  H O N AR/39.948/\nEND\n\nSPECIES\n  H2 O2 H2O OH H O HO2 N2\nEND\n\nTHERMO ALL\n   300.000  1000.000  5000.000\nH2O               L 8/89H   2O   1    0    0G   200.000  3500.000  1000.000    1\n 3.03399249E+00 2.17691804E-03-1.64072518E-07-9.70419870E-11 1.68200992E-14    2\n-3.00042971E+04 4.96677010E+00 4.19864056E+00-2.03643410E-03 6.52040211E-06    3\n-5.48797062E-09 1.77197817E-12-3.02937267E+04-8.49032208E-01                   4\nEND\n\nREACTIONS KCAL/MOLE MOLES\n  ! Chain branching\n  H + O2 <=> O + OH                 1.915E+14   0.00   16.44\n  O + H2 = H + OH                   5.080E+04   2.67    6.29\n  H2 + O2 => 2 OH                   1.700E+13   0.00   47.78\n  ! Three-body recombination\n  H + OH + M <=> H2O + M            2.200E+22  -2.00    0.00\n    H2/2.5/ H2O/12.0/ N2/1.0/\n  ! Falloff reaction with LOW + TROE\n  H + O2 (+M) <=> HO2 (+M)          1.475E+12   0.60    0.00\n    LOW / 6.366E+20 -1.72 0.525 /\n    TROE / 0.5 1.0E-30 1.0E+30 1.0E+100 /\n    H2/2.0/ H2O/11.0/\n  ! Duplicate reaction pair\n  HO2 + HO2 <=> H2O + O2            1.300E+11   0.00   -1.63\n    DUPLICATE\n  HO2 + HO2 <=> H2O + O2            4.200E+14   0.00   11.98\n    DUP\n  ! Explicit REV and PLOG + SRI\n  O + O + M <=> O2 + M              1.890E+13   0.00   -1.788\n    REV / 1.800E+18 -1.00 118.0 /\n  H + O2 <=> HO2                    1.000E+12   0.00    0.00\n    PLOG / 0.1 1.0E+11 0.0 0.0 /\n    PLOG / 1.0 1.0E+12 0.0 0.0 /\n    PLOG / 10.0 5.0E+12 0.0 0.0 /\nEND",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cif",
    name: "CIF",
    tier: "beta",
    ext: "cif",
    extensions: [".cif"],
    family: "plaintext",
    defaultCode:
      "( Top-level comment (with nested parens) );\n      DS 1 100/2;\n        9 INV_CELL;\n        L CAA;\n        B 4 6 2 3;\n      DF;\n      DD 1;\n      C 1 T 500 200;\n      E",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cplex-lp",
    name: "CPLEX LP-compat",
    tier: "beta",
    ext: "lp",
    extensions: [".lp"],
    family: "plaintext",
    defaultCode:
      "\\\\ Standard CPLEX LP full-feature test\nMaximize\n  obj: 3 x1 + 2.5 x2 - 4 x3 + 1.5e1 x4 + 10\nSubject To\n  c1: x1 + 2 x2 <= 10\n  c2: 3 x1 - x3 >= 4\n  c3: x2 + x4 = 6\nBounds\n  0 <= x1 <= 8\n  x2 >= 1\n  x3 free\n  -inf <= x4 <= +infinity\nGenerals\n  x1\nBinaries\n  y1 y2\nSemi-Continuous\n  s1\nSOS\n  sos1: S1:: y1:1 y2:2\nEnd",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "csmp",
    name: "CSMP",
    tier: "beta",
    ext: "csmp",
    extensions: [".csmp"],
    family: "plaintext",
    defaultCode:
      "* IBM System/360 CSMP Damped Spring-Mass Example\nTITLE DAMPED SPRING-MASS SYSTEM\nINITIAL\n  CONST PI2 = 6.2831853\n  PARAM M = 1.0, C = 0.4, K = 4.0\n  INCON X0 = 1.0, V0 = 0.0\n  FIXED NSTEP\n  WN = SQRT(K / M)\nDYNAMIC\nSORT\n  XDD = (-C * XD - K * X) / M\n  XD = INTGRL(V0, XDD)\n  X = INTGRL(X0, XD)\nNOSORT\n  ENERGY = 0.5 * M * XD**2 + ...\n           0.5 * K * X**2\nTERMINAL\n  FINAL_E = ENERGY\nTIMER FINTIM = 10.0, DELT = 0.01, PRDEL = 0.5, OUTDEL = 0.5\nMETHOD RKSFX\nPRINT X, XD, ENERGY\nPRTPLT X(XD)\nEND\nSTOP",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cyme",
    name: "CYME-compat",
    tier: "pre-alpha",
    ext: "sxst",
    extensions: [".sxst"],
    family: "plaintext",
    defaultCode:
      "<CymeStudy>\n  <NetworkID>Feeder_12_47</NetworkID>\n  <Frequency>60</Frequency>\n  <Node><NodeID>SUB_1</NodeID><NominalKV>12.47</NominalKV></Node>\n  <Node><NodeID>N_2</NodeID><NominalKV>12.47</NominalKV></Node>\n  <Source><SourceID>SRC_1</SourceID><NodeID>SUB_1</NodeID><NominalKV>12.47</NominalKV><OperatingKV>12.72</OperatingKV></Source>\n  <Section>\n    <SectionID>SEC_1_2</SectionID>\n    <FromNodeID>SUB_1</FromNodeID>\n    <ToNodeID>N_2</ToNodeID>\n    <Phase>ABC</Phase>\n    <Length>500</Length>\n    <DeviceType>OverheadLine</DeviceType>\n    <R1>0.2</R1>\n    <X1>0.4</X1>\n  </Section>\n  <SpotLoad><LoadID>L_2</LoadID><NodeID>N_2</NodeID><Phase>ABC</Phase><KW>350</KW><KVAR>120</KVAR></SpotLoad>\n</CymeStudy>",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "datcom",
    name: "DATCOM",
    tier: "beta",
    ext: "dcm",
    extensions: [".dcm"],
    family: "plaintext",
    defaultCode:
      '@modelscript/datcom`.\n *\n * Verifies:\n * 1. High-aspect-ratio unswept NACA 0012 wing CL_alpha vs Prandtl lifting-line 2*pi / (1 + 2/AR)\n * 2. Prandtl-Glauert subsonic Mach scaling CL_alpha(M) / CL_alpha(0)\n * 3. Induced drag polar CD_i = CL^2 / (pi * e * AR)\n * 4. Phugoid & short-period linearized longitudinal modal parity\n */\n\nimport assert from "node:assert/strict";\nimport { describe, it } from "node:test";\nimport { DATCOM_AIRCRAFT_TEMPLATES } from "../src/catalog/datcom-std-schemas.js";\nimport { parseDatcomDeck } from "../src/parser/deck-parser.js";\nimport { solveDatcomCase } from "../src/solver/aero-solver.js";\n\nfunction relErr(actual: number, expected: number): number {\n  return Math.abs(actual - expected) / Math.max(1e-12, Math.abs(expected));\n}\n\ndescribe("DATCOM Semi-Empirical Aerodynamic Benchmarks", () => {\n  it("matches Prandtl lifting-line CL_alpha = 2*pi/(1 + 2/AR) for high-AR unswept NACA 0012 wing", () => {\n    const deck = parseDatcomDeck(\n      [\n        "CASEID HIGH AR NACA 0012 WING",\n        "DIM M",\n        "DERIV DEG",\n        " $FLTCON NMACH=1.0, MACH(1)=0.05, NALPHA=5.0, ALSCHD(1)=-2.0,0.0,2.0,4.0,6.0, NALT=1.0, ALT(1)=0.0$",\n        " $WGPLNF CHRDR=1.0, CHRDTP=1.0, SSPN=6.0, SAVSI=0.0, CHSTAT=0.25, TYPE=1.0$",\n        "NACA-W-4-0012",\n      ].join("\\n"),\n    );\n\n    const res = solveDatcomCase(deck.cases[0]!);\n    const AR = 12.0; // b = 12 m, c = 1 m -> AR = 12\n    assert.ok(relErr(res.aspectRatio, AR) < 1e-6);\n\n    const liftingLineCLalpha = (2 * Math.PI) / (1 + 2 / AR);\n    const err = relErr(res.CLalphaPerRad, liftingLineCLalpha);\n    const tolerance = 0.025; // Helmbold/Polhamus vs Prandtl lifting-line within 2.5% at AR=12\n    assert.ok(\n      err < tolerance,',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "doe2",
    name: "DOE-2 BDL",
    tier: "beta",
    ext: "inp",
    extensions: [".inp"],
    family: "plaintext",
    defaultCode:
      'INPUT LOADS UNITS = SI ..\n"M1" = MATERIAL TYPE = PROPERTIES THICKNESS = 0.2 CONDUCTIVITY = 1.4 ..\nSTOP ..',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "dxf",
    name: "DXF-compat",
    tier: "beta",
    ext: "dxf",
    extensions: [".dxf"],
    family: "plaintext",
    defaultCode:
      ');\n\n      // Verify stadium (2 straight edges + 2 semicircular caps) via computeLwPolylineLength & Area\n      const stadium = {\n        type: "LWPOLYLINE" as const,\n        layer: "0",\n        line: 1,\n        startOffset: 0,\n        endOffset: 1,\n        closed: true,\n        elevation: 0,\n        vertices: [\n          { x: 0, y: 0, bulge: 0 },\n          { x: 30, y: 0, bulge: 1 },\n          { x: 30, y: 10, bulge: 0 },\n          { x: 0, y: 10, bulge: 1 },\n        ],\n      };\n      const expectedStadiumPerim = 2 * 30 + 2 * Math.PI * 5;\n      const expectedStadiumArea = 30 * 10 + Math.PI * 25;\n      assertRelErr(computeLwPolylineLength(stadium), expectedStadiumPerim, tolerance, "stadium.perimeter");\n      assertRelErr(computeLwPolylineArea(stadium), expectedStadiumArea, tolerance, "stadium.area");\n    }\n  });\n\n  it("matches analytical hierarchical nested INSERT transforms (base point, scale, rotation, translation)", () => {\n    const tolerance = 1e-9;\n    // Leaf block',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "dynamo",
    name: "DYNAMO",
    tier: "beta",
    ext: "dyn",
    extensions: [".dyn"],
    family: "plaintext",
    defaultCode:
      "NOTE POPULATION GROWTH MODEL\n* CLASSIC MIT DYNAMO DECK\nL POP.K=POP.J+(DT)*(BIRTH.JK-DEATH.JK)\nN POP=1000\nR BIRTH.KL=POP.K*BR.K\nR DEATH.KL=POP.K*DR\nA BR.K=TABHL(BRTAB,CROWD.K,0,4,1)\nA CROWD.K=POP.K/CAP\nS NETGR.K=BIRTH.JK-DEATH.JK\nC DR=0.02, CAP=5000\nT BRTAB=0.05/0.04/0.03/0.02/0.01\nSPEC DT=0.25/LENGTH=50/PRTPER=5/PLTPER=2\nPRINT POP,BIRTH,DEATH\nPLOT POP=P(0,6000)/BIRTH=B\nRUN BASE",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "edif",
    name: "EDIF",
    tier: "beta",
    ext: "edf",
    extensions: [".edf"],
    family: "plaintext",
    defaultCode:
      '(edif rc_divider\n  (edifVersion 2 0 0)\n  (edifLevel 0)\n  (keywordMap (keywordLevel 0))\n  (status\n    (written\n      (timeStamp 2026 11 22 12 0 0)\n      (author "ModelScript")\n      (program "msx" (version "0.1.0"))\n      (comment "Sample EDIF 2.0.0 netlist")))\n  (external PRIMITIVES\n    (edifLevel 0)\n    (technology (numberDefinition))\n    (cell RES\n      (cellType GENERIC)\n      (view netlist\n        (viewType NETLIST)\n        (interface\n          (port P (direction INOUT))\n          (port N (direction INOUT)))))\n    (cell CAP\n      (cellType GENERIC)\n      (view netlist\n        (viewType NETLIST)\n        (interface\n          (port P (direction INOUT))\n          (port N (direction INOUT))))))\n  (library WORK\n    (edifLevel 0)\n    (technology (numberDefinition))\n    (cell (rename TopDiv "Top-Divider")\n      (cellType GENERIC)\n      (view netlist\n        (viewType NETLIST)\n        (interface\n          (port VIN (direction INPUT))\n          (port VOUT (direction OUTPUT))\n          (port GND (direction INOUT)))\n        (contents\n          (instance R1\n            (viewRef netlist (cellRef RES (libraryRef PRIMITIVES)))\n            (property R (number (e 10 3)))\n            (designator "R1"))\n          (instance C1\n            (viewRef netlist (cellRef CAP (libraryRef PRIMITIVES)))\n            (property C (string "100nF")))\n          (net N_IN (joined (portRef VIN) (portRef P (instanceRef R1))))\n          (net N_OUT (joined (portRef VOUT) (portRef N (instanceRef R1)) (portRef P (instanceRef C1))))\n          (net N_GND (joined (portRef GND) (portRef N (instanceRef C1))))))))\n  (design TopDesign (cellRef TopDiv (libraryRef WORK))))',
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "diagram",
  },
  {
    id: "endf6",
    name: "ENDF-6",
    tier: "beta",
    ext: "endf",
    extensions: [".endf"],
    family: "plaintext",
    defaultCode:
      " 9228 1451 1234567890   0  0  0  0  0  0  0  0  0 92235 1451    1\n 9.223500+4 2.330250+2         -1          0          0          0 9228 1451    2\n 0.000000+0 0.000000+0          0          0          0          6 9228 1451    3\n 1.000000+0 2.000000+7          3          0         10          2 9228 1451    4\n 92-U-235   BNL        EVAL-JUL20  ENDF/B-VIII.0                 9228 1451    5",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "esl",
    name: "ESL",
    tier: "beta",
    ext: "esl",
    extensions: [".esl"],
    family: "plaintext",
    defaultCode:
      "-- ESA ESL Orbital & Attitude Study\nSTUDY OrbitStudy\n  PACKAGE Constants\n    CONSTANT REAL: MU = 3.986004418e14;\n    CONSTANT REAL: G0 = 9.80665;\n  END PACKAGE Constants\n\n  SUBMODEL AttCtrl(IN REAL: err; OUT REAL: u)\n    CONSTANT REAL: KP = 2.5;\n  DYNAMIC\n    u = -KP * err;\n  END SUBMODEL AttCtrl\n\n  MODEL Spacecraft\n    REAL: theta, omega, u;\n    INTEGER: mode = 0;\n    LOGICAL: active = TRUE;\n  INITIAL\n    theta = 0.5;\n    omega = 0.0;\n  DYNAMIC\n    AttCtrl(theta, u);\n    theta' = omega;\n    omega' = u;\n    IF theta > 0.1 THEN\n      mode = 1;\n    ELSE\n      mode = 0;\n    END_IF\n    WHEN theta <= 0.0 THEN\n      active := FALSE;\n    END_WHEN\n  STEP\n    mode = mode + 1;\n  TERMINAL\n    active = FALSE;\n  END MODEL Spacecraft\n\n  SEGMENT PostFlight\n    REAL: metric = 0.0;\n  DYNAMIC\n    metric = 1.0;\n  END SEGMENT PostFlight\nEND STUDY OrbitStudy",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "esterel",
    name: "Esterel",
    tier: "beta",
    ext: "strl",
    extensions: [".strl"],
    family: "plaintext",
    defaultCode:
      "% Classic Berry ABRO module\n      %{ Multi-line Esterel comment }%\n      module ABRO:\n      input A, B, R;\n      output O;\n      loop\n        [ await A || await B ];\n        emit O\n      each R\n      end module",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "fits",
    name: "FITS",
    tier: "beta",
    ext: "fits",
    extensions: [".fits"],
    family: "plaintext",
    defaultCode:
      ",\n        projection,\n        crpix1: 512.5,\n        crpix2: 512.5,\n        crval1: 210.8023,\n        crval2: 54.3489,\n        cd1_1: -scale * Math.cos(theta),\n        cd1_2: scale * Math.sin(theta),\n        cd2_1: scale * Math.sin(theta),\n        cd2_2: scale * Math.cos(theta),\n        lonpole: 180.0,\n      };\n\n      for (const px of testPixels) {\n        const sky = pixelToWorld(wcs, px);\n        const recovered = worldToPixel(wcs, sky);\n        const relErrX = Math.abs(recovered.x - px.x) / Math.max(1.0, Math.abs(px.x));\n        const relErrY = Math.abs(recovered.y - px.y) / Math.max(1.0, Math.abs(px.y));\n\n        assert.ok(\n          relErrX < 1e-10 && relErrY < 1e-10,",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gams",
    name: "GAMS-compat",
    tier: "beta",
    ext: "gms",
    extensions: [".gms"],
    family: "plaintext",
    defaultCode:
      "$title A Transportation Problem (TRNSPORT, SEQ=1)\n* Classic Dantzig (1963) transportation problem\n$ontext\n  Multi-line block comment ignored by the lexer.\n$offtext\n\nSets\n  i   canning plants   / seattle, san-diego /\n  j   markets          / new-york, chicago, topeka / ;\n\nParameters\n  a(i)  capacity of plant i in cases\n    / seattle    350\n      san-diego  600 /\n  b(j)  demand at market j in cases\n    / new-york   325\n      chicago    300\n      topeka     275 / ;\n\nTable d(i,j)  distance in thousands of miles\n                  new-york  chicago  topeka\n  seattle            2.5      1.7     1.8\n  san-diego          2.5      1.8     1.4 ;\n\nScalar f  freight in dollars per case per thousand miles / 90 / ;\nParameter c(i,j)  transport cost in thousands of dollars per case ;\nc(i,j) = f * d(i,j) / 1000 ;\n\nVariables\n  x(i,j)  shipment quantities in cases\n  z       total transportation costs in thousands of dollars ;\nPositive Variable x ;\n\nEquations\n  cost        define objective function\n  supply(i)   observe supply limit at plant i\n  demand(j)   satisfy demand at market j ;\n\ncost..        z  =e=  sum((i,j), c(i,j)*x(i,j)) ;\nsupply(i)..   sum(j, x(i,j))  =l=  a(i) ;\ndemand(j)..   sum(i, x(i,j))  =g=  b(j) ;\n\nModel transport / all / ;\nSolve transport using lp minimizing z ;\nDisplay x.l, x.m, z.l ;",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gaussian",
    name: "Gaussian-compat",
    tier: "beta",
    ext: "gjf",
    extensions: [".gjf"],
    family: "plaintext",
    defaultCode:
      "! Water optimization and frequency calculation\n%chk=water.chk\n%mem=4GB\n%nprocshared=8\n%rwf=water.rwf\n#p B3LYP/6-31G(d) opt=(tight,calcfc) freq scrf=(pcm,solvent=water) pop=full scf=tight\n\nWater B3LYP/6-31G(d) Opt+Freq\n\n0 1\nO   0.000000   0.000000   0.117300\nH   0.000000   0.757200  -0.469200\nH   0.000000  -0.757200  -0.469200",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gcode",
    name: "G-code",
    tier: "beta",
    ext: "nc",
    extensions: [".gcode", ".nc", ".cnc", ".tap"],
    family: "plaintext",
    defaultCode: `%
O2026 (3-AXIS SENSOR BRACKET VMC)
(STOCK 146 96 28)
G21 G90 G17 G40 G49 G80

(OP: T1 Face Mill Top)
T01 M06
(TOOL D=50 TYPE=FACE)
S3200 M03
G00 X-85.0 Y-32.0 Z15.0
G00 Z2.0
G01 Z-1.5 F450.0
G01 X85.0 F1200.0
G00 Y0.0
G01 X-85.0
G00 Y32.0
G01 X85.0
G00 Z15.0

(OP: T2 Rough Pocket & Island)
M05
T02 M06
(TOOL D=12 TYPE=FLAT)
S6800 M03
G00 X-42.0 Y-20.0 Z12.0
G01 Z-5.5 F280.0
G01 X42.0 Y-20.0 F820.0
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
G01 Z-10.5 F240.0
G01 X42.0 Y-20.0 F760.0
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
G01 Z-10.5 F240.0
G01 X36.0 Y-12.0 F760.0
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
G01 Z-11.0 F260.0
G01 X45.0 Y-23.0 F640.0
G03 X51.0 Y-17.0 I0.0 J6.0
G01 X51.0 Y17.0
G03 X45.0 Y23.0 I-6.0 J0.0
G01 X-45.0 Y23.0
G03 X-51.0 Y17.0 I0.0 J-6.0
G01 X-51.0 Y-17.0
G03 X-45.0 Y-23.0 I6.0 J0.0
G00 Z5.0
G00 X-16.0 Y0.0
G01 Z-11.0 F220.0
G02 X16.0 Y0.0 I16.0 J0.0 F520.0
G02 X-16.0 Y0.0 I-16.0 J0.0
G00 Z15.0

(OP: T4 Drill 4-Hole Bolt Pattern)
M05
T04 M06
(TOOL D=6 TYPE=DRILL)
S4500 M03
G00 X-60.0 Y-35.0 Z15.0
G81 X-60.0 Y-35.0 Z-22.0 R2.0 F240.0
X60.0 Y-35.0 Z-22.0
X60.0 Y35.0 Z-22.0
X-60.0 Y35.0 Z-22.0
G80
G00 Z25.0
M05
M30
%`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "gdsii",
    name: "GDSII",
    tier: "beta",
    ext: "gds",
    extensions: [".gds", ".gds2", ".gdt", ".gdsii"],
    family: "plaintext",
    defaultCode:
      '# Cleanroom CMOS sample layout\nHEADER 600\nBGNLIB\nLIBNAME CMOS_TEST_LIB\nUNITS 1e-3 1e-9\n\nBGNSTR\nSTRNAME VIA_CELL\n  BOUNDARY\n  LAYER 4\n  DATATYPE 0\n  XY 0: 0  220: 0  220: 220  0: 220  0: 0\n  ENDEL\nENDSTR\n\nBGNSTR\nSTRNAME TOP_CELL\n  BOUNDARY\n  LAYER 1\n  DATATYPE 0\n  XY 0: 0  2000: 0  2000: 2000  0: 2000  0: 0\n  ENDEL\n  PATH\n  LAYER 5\n  DATATYPE 0\n  PATHTYPE 2\n  WIDTH 240\n  XY 100: 500  1900: 500\n  ENDEL\n  SREF\n  SNAME VIA_CELL\n  STRANS 1000000000000000\n  MAG 1.0\n  ANGLE 90.0\n  XY 500: 500\n  ENDEL\n  AREF\n  SNAME VIA_CELL\n  COLROW 2 3\n  XY 0: 0  1000: 0  0: 1500\n  ENDEL\n  TEXT\n  LAYER 5\n  TEXTTYPE 0\n  XY 100: 500\n  STRING "VDD"\n  ENDEL\nENDSTR\nENDLIB',
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "diagram",
  },
  {
    id: "gerber",
    name: "Gerber",
    tier: "beta",
    ext: "gbr",
    extensions: [".gbr"],
    family: "plaintext",
    defaultCode: RETRO64_GERBER_CODE,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "gpss",
    name: "GPSS",
    tier: "beta",
    ext: "gps",
    extensions: [".gps"],
    family: "plaintext",
    defaultCode:
      "* MODEL: GordonBarbershop\n* Geoffrey Gordon (1961) Classic Single-Barber Queueing Model\n      GENERATE 18,6         ; Customers arrive every 18 +/- 6 minutes\n      QUEUE    LINE         ; Enter waiting line\n      SEIZE    JOE          ; Capture barber Joe\n      DEPART   LINE         ; Leave waiting line\n      ADVANCE  16,4         ; Haircut takes 16 +/- 4 minutes\n      RELEASE  JOE          ; Free barber Joe\n      TERMINATE 1           ; Customer exits\n      START    100          ; Simulate 100 customers\n      END",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "grib",
    name: "WMO GRIB",
    tier: "beta",
    ext: "grb",
    extensions: [".grb"],
    family: "plaintext",
    defaultCode:
      '# Synoptic 500 hPa Temperature & Geopotential Height\nGRIB edition=1\n  IS {\n    edition = 1\n  }\n  PDS {\n    tableVersion = 2\n    center = 7\n    parameter = TMP\n    levelType = ISBL\n    level = 500\n    date = "2026-01-15T12:00"\n    decimalScale = 1\n  }\n  GDS {\n    gridType = 0\n    ni = 3\n    nj = 2\n    la1 = 60.0\n    lo1 = -100.0\n    la2 = 40.0\n    lo2 = -60.0\n    di = 20.0\n    dj = 20.0\n  }\n  BDS {\n    bitsPerValue = 16\n    binaryScale = 0\n    referenceValue = 240.0\n    values = [245.2, 246.8, 248.1, 252.0, 253.5, 255.4]\n  }\n7777',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gridlabd",
    name: "GRIDLABD",
    tier: "pre-alpha",
    ext: "glm",
    extensions: [".glm"],
    family: "plaintext",
    defaultCode:
      "// IEEE 4-node test feeder excerpt\n#set profiler=1\n#define VSOURCE=7200\n\nclock {\n  timezone EST+5EDT;\n  starttime '2000-01-01 00:00:00';\n  stoptime '2000-01-01 01:00:00';\n}\n\nmodule powerflow {\n  solver_method NR;\n}\n\nschedule load_shape {\n  * 0-5 * * * 0.5;\n  * 6-17 * * * 1.0;\n  * 18-23 * * * 0.8;\n}\n\nobject overhead_line_conductor:100 {\n  name cond_336;\n  resistance 0.306;\n}\n\nobject line_configuration:300 {\n  name lc_300;\n  conductor_A cond_336;\n  z11 0.4576+1.0780j;\n}\n\nobject transformer_configuration:400 {\n  name xfmr_cfg_400;\n  connect_type WYE_WYE;\n  power_rating 6000 kVA;\n  primary_voltage 12470 V;\n  secondary_voltage 4160 V;\n  resistance 0.01;\n  reactance 0.06;\n}\n\nobject node {\n  name node_1;\n  phases ABCN;\n  bustype SWING;\n  nominal_voltage 7.2 kV;\n}\n\nobject node {\n  name node_2;\n  phases ABCN;\n  nominal_voltage 7200 V;\n}\n\nobject overhead_line {\n  name line_1_2;\n  phases ABCN;\n  from node_1;\n  to node_2;\n  length 2000 ft;\n  configuration lc_300;\n}\n\nobject transformer {\n  name xfmr_2_3;\n  phases ABCN;\n  from node_2;\n  to node_3;\n  configuration xfmr_cfg_400;\n}\n\nobject load {\n  name node_3;\n  phases ABCN;\n  nominal_voltage 2400 V;\n  constant_power_A 1800+871.78j kVA;\n  constant_power_B 1800+871.78j kVA;\n  constant_power_C 1800+871.78j kVA;\n\n  object inverter {\n    name inv_3;\n    rated_power 50 kW;\n    object solar {\n      name pv_3;\n      area 250;\n      efficiency 0.2;\n    }\n  }\n}",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "hdf4",
    name: "NCSA HDF4",
    tier: "beta",
    ext: "hdf",
    extensions: [".hdf"],
    family: "plaintext",
    defaultCode:
      '# NASA EOS-HDF MODIS Radiance Granule\nHDF4 MODIS_Granule VERSION="4.2"\n  ATTR Mission = "Terra"\n  ATTR Instrument = "MODIS"\n\n  SDS Radiance TYPE=FLOAT32 REF=10 UNIT="W/(m2.sr.um)"\n    DIM lines = 2\n    DIM pixels = 3\n    ATTR scale_factor = 0.01\n    ATTR add_offset = 0.5\n    ATTR _FillValue = -999\n    DATA [10.0, 20.5, 30.0, 40.5, 50.0, 60.5]\n  END\n\n  VDATA Telemetry CLASS="OrbitMeta" REF=20\n    FIELD timestamp : FLOAT64\n    FIELD mode : INT16\n    DATA [1000.25, 1]\n    DATA [1001.50, 2]\n  END\n\n  RASTER8 Quicklook WIDTH=2 HEIGHT=2 REF=30\n    DATA [0, 85, 170, 255]\n  END\n\n  VGROUP SwathRoot CLASS="SWATH" REF=40\n    MEMBER SDS Radiance\n    MEMBER VDATA Telemetry\n    MEMBER RASTER8 Quicklook\n  END\nEND',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "hec1",
    name: "HEC-1",
    tier: "beta",
    ext: "hec1",
    extensions: [".hec1"],
    family: "plaintext",
    defaultCode:
      "ID   WATERSHED MODEL 1 - URBAN BASIN\nIT   15   01JAN2025   0000   48\nIO   5\nKK   SUB1\nKM   RUNOFF FROM SUBBASIN 1\nBA   2.45\nPB   4.20\nLS   0   78\nUD   0.85\nKK   OUTLET\nKM   COMBINE HYDROGRAPHS\nHC   1\nZZ",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "hec2",
    name: "HEC-2",
    tier: "beta",
    ext: "hc2",
    extensions: [".hc2"],
    family: "plaintext",
    defaultCode:
      "T1   HEC-2 WATER SURFACE PROFILE EXAMPLE\nT2   TRAPEZOIDAL CHANNEL REACH\nJ1   0   2   0   0   0   0   0   0   0   1250\nNC   0.04   0.04   0.03   0.1   0.3\nX1   100   4   100   140   0   0   0\nGR   10.0   90   2.0   100   2.0   140   10.0   150\nX1   200   4   100   140   500   500   500\nGR   10.5   90   2.5   100   2.5   140   10.5   150\nEJ",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "iec104",
    name: "IEC104",
    tier: "pre-alpha",
    ext: "iec104",
    extensions: [".iec104"],
    family: "plaintext",
    defaultCode:
      "station North_RTU ca=101 oa=1 port=2404 k=12 w=8 t1=15 t2=10\npoint 1001 M_SP_TB_1 Breaker_52A init=1\npoint 2001 M_ME_TF_1 Bus_kV units=kV scale=1.0 offset=0.0 deadband=0.2 init=138.0",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ieee-cdf",
    name: "IEEE CDF",
    tier: "beta",
    ext: "cdf",
    extensions: [".cdf"],
    family: "plaintext",
    defaultCode:
      '01/01/73 TEST 100.0 1973 S FREE_FORMAT_CASE\nBUS DATA FOLLOWS\n1 "Slack Bus" 1 1 3 1.05 0.0 0.0 0.0 100.0 0.0 230.0 1.05 0.0 0.0 0.0 0.0 0\n2 "Load Bus" 1 1 0 1.00 0.0 80.0 20.0 0.0 0.0 230.0 0.0 0.0 0.0 0.0 0.0 0\n-999\nBRANCH DATA FOLLOWS\n1 2 1 1 1 0 0.01 0.05 0.02 150 150 150 0 0 0.0 0.0\n-999\nTIE LINES FOLLOWS\n1 1 2 2 1\n-999\nEND OF DATA',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "iges",
    name: "IGES",
    tier: "beta",
    ext: "igs",
    extensions: [".igs"],
    family: "plaintext",
    defaultCode: 'D1`"));\n    assert.ok(dHover.contents.value.includes("Type',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ihex",
    name: "HEX-compat (Intel HEX)",
    tier: "beta",
    ext: "hex",
    extensions: [".hex"],
    family: "plaintext",
    defaultCode:
      ":100000000C9434000C943E000C943E000C943E007C\n:100010000C943E000C943E000C943E000C943E0068\n:1000200011241FBECFEFD8E0DEBFCDBF11E0A0E09A\n:040030000C9400003A\n:00000001FF",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "irig106",
    name: "IRIG 106",
    tier: "beta",
    ext: "tmats",
    extensions: [".tmats"],
    family: "plaintext",
    defaultCode:
      "COMMENT:Flight Test Telemetry Configuration;\nG\\\\PN:X_15_FLIGHT_042;\nG\\\\TA:X15_SHIP_3;\nG\\\\106:04;\nG\\\\DSI-1:PCM_SOURCE_1;\nG\\\\DST-1:RF;\nT-1\\\\ID:TX_SBAND;\nT-1\\\\RF1:2250.5;\nT-1\\\\RF2:1000;\nT-1\\\\RF4:PCM/FM;\nM-1\\\\ID:MUX_1;\nM-1\\\\BB1:PCM;\nM-1\\\\BB2:FM;\nM-1\\\\BB\\\\DLN:PCM_LINK_1;\nP-1\\\\DLN:PCM_LINK_1;\nP-1\\\\D1:128000;\nP-1\\\\D2:NRZ-L;\nP-1\\\\F1:16;\nP-1\\\\F2:M;\nP-1\\\\F3:NO;\nP-1\\\\MF\\\\N:4;\nP-1\\\\MF1:6;\nP-1\\\\MF2:128;\nP-1\\\\MF3:FPT;\nP-1\\\\MF4:FE6B2840;\nD-1\\\\DLN:PCM_LINK_1;\nD-1\\\\MLN-1:PRIMARY_LIST;\nD-1\\\\MN-1-1:PITCH_RATE;\nD-1\\\\WP-1-1:1;\nD-1\\\\WI-1-1:2;\nD-1\\\\MN-1-2:CHAMBER_P;\nD-1\\\\WP-1-2:2;\nD-1\\\\FP-1-2:1;\nD-1\\\\FI-1-2:2;\nC-1\\\\DCN:PITCH_RATE;\nC-1\\\\MN1:Pitch Angular Rate;\nC-1\\\\MN3:DEG/S;\nC-1\\\\BFM:UNS;\nC-1\\\\DCT:COE;\nC-1\\\\CO-0:-100.0;\nC-1\\\\CO-1:0.0030517578125;\nC-2\\\\DCN:CHAMBER_P;\nC-2\\\\MN3:PSI;\nC-2\\\\DCT:PRS;\nC-2\\\\PS1-1:0;\nC-2\\\\PS2-1:0;\nC-2\\\\PS1-2:4095;\nC-2\\\\PS2-2:1000;",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "iucr-cif",
    name: "IUCr CIF",
    tier: "beta",
    ext: "cif",
    extensions: [".cif"],
    family: "plaintext",
    defaultCode:
      "# Header comment\ndata_test_block\n_publ_author_name 'O'Brien, J.'\n_publ_section_title \"Crystal Structure of SiO2\"\n_audit_creation_method\n;\nGenerated by ModelScript\nMulti-line semicolon text field\n;\n_cell_length_a 5.4310(2)\n_cell_length_b 5.4310(2)\n_cell_length_c 5.4310(2)\n_cell_angle_alpha 90\n_cell_angle_beta ?\n_cell_angle_gamma .\n\nloop_\n_atom_site_label\n_atom_site_type_symbol\n_atom_site_fract_x\n_atom_site_fract_y\n_atom_site_fract_z\nSi1 Si 0.0 0.0 0.0",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "jcamp-dx",
    name: "JCAMP-DX",
    tier: "beta",
    ext: "jdx",
    extensions: [".jdx"],
    family: "plaintext",
    defaultCode:
      "##TITLE=Acetone FTIR Spectrum\n##JCAMP-DX=4.24\n##DATA TYPE=INFRARED SPECTRUM\n##ORIGIN=ModelScript Cleanroom Lab\n##OWNER=PUBLIC DOMAIN\n##XUNITS=1/CM\n##YUNITS=ABSORBANCE\n##FIRSTX=1750\n##LASTX=1700\n##NPOINTS=6\n##XFACTOR=1\n##YFACTOR=0.01\n$ Carbonyl C=O stretch region\n##XYDATA=(X++(Y..Y))\n1750 10 25 85 110 40 12\n##END=",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "jedec",
    name: "JEDEC JESD3",
    tier: "beta",
    ext: "jed",
    extensions: [".jed"],
    family: "plaintext",
    defaultCode: "JEDEC PAL22V10 FUSE MAP*\nQF0020*\nF0*\nL0000 1010101010*\nL0010 0101010101*\nC05A5*",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "kicad",
    name: "KICAD",
    tier: "beta",
    ext: "kicad_pcb",
    extensions: [".kicad_pcb", ".kicad_sch"],
    family: "plaintext",
    defaultCode: RETRO64_KICAD_PCB,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "las",
    name: "LAS",
    tier: "pre-alpha",
    ext: "las",
    extensions: [".las"],
    family: "plaintext",
    defaultCode:
      "~VERSION INFORMATION\n VERS.                          2.0 : CWLS LOG ASCII STANDARD - VERSION 2.0\n WRAP.                          NO  : ONE LINE PER DEPTH STEP\n~WELL INFORMATION\n STRT.M                       1000.0 : START DEPTH\n STOP.M                       1001.5 : STOP DEPTH\n STEP.M                          0.5 : STEP\n NULL.                       -999.25 : NULL VALUE\n WELL.                      TEST-01  : WELL NAME\n~CURVE INFORMATION\n DEPT.M                              : DEPTH\n GR  .GAPI                           : GAMMA RAY\n RHOB.G/C3                           : BULK DENSITY\n NPHI.V/V                            : NEUTRON POROSITY\n~PARAMETER INFORMATION\n BHT .DEGC                      78.5 : BOTTOM HOLE TEMP\n~OTHER\n Sample synthetic carbonate interval\n~ASCII\n 1000.0  45.0  2.40  0.18\n 1000.5  55.0 -999.25 0.21\n 1001.0  65.0  2.55  0.14\n 1001.5  75.0  2.60  0.12",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lsdyna",
    name: "LS-DYNA-compat",
    tier: "beta",
    ext: "k",
    extensions: [".k"],
    family: "plaintext",
    defaultCode:
      "*KEYWORD\n$ Comment line before title\n*TITLE\n1D Steel Bar Explicit Dynamics\n*NODE\n$# nid, x, y, z, tc, rc\n1, 0.0, 0.0, 0.0, 7, 7\n2, 0.5, 0.0, 0.0, 0, 0\n3, 1.0, 0.0, 0.0, 0, 0\n*ELEMENT_BEAM\n1, 1, 1, 2, 0\n2, 1, 2, 3, 0\n*PART\nSteel Bar\n1, 1, 1, 0, 0, 0, 0, 0\n*SECTION_BEAM\n1, 3, 1.0\n0.001, 0.0, 0.0, 0.0\n*MAT_ELASTIC\n1, 7850.0, 2.1e11, 0.3\n*SET_NODE_LIST\n10\n1\n*BOUNDARY_SPC_SET\n10, 0, 1, 1, 1, 1, 1, 1\n*BOUNDARY_SPC_NODE\n2, 0, 0, 1, 1, 0, 0, 0\n*INITIAL_VELOCITY\n0, 0, 0\n5.0, 0.0, 0.0, 0.0, 0.0, 0.0\n*DEFINE_CURVE\n1, 0, 1.0, 1.0, 0.0, 0.0\n0.0, 1.0\n0.01, 0.0\n*LOAD_NODE_POINT\n3, 1, 1, 1000.0\n*CONTROL_TERMINATION\n0.005, 0, 0.0, 0.0, 0.0\n*CONTROL_TIMESTEP\n0.0, 0.9, 0, 0.0, 0.0\n*DATABASE_GLSTAT\n1.0e-5, 0, 0, 1\n*END",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lustre",
    name: "Lustre",
    tier: "beta",
    ext: "lus",
    extensions: [".lus"],
    family: "plaintext",
    defaultCode:
      "-- Global constants and type aliases\nconst\n  DT: real = 0.01;\n  LIMIT: int = 10;\n\ntype\n  Signal = real;\n\n/* Stateless helper function */\nfunction Clamp(x, lo, hi: real) returns (y: real);\nlet\n  y = if x < lo then lo else if x > hi then hi else x;\ntel\n\n(* Stateful synchronous node *)\nnode Counter(reset: bool) returns (n: int);\nvar\n  next_n: int;\nlet\n  next_n = 0 -> pre(n) + 1;\n  n = if reset then 0 else next_n;\n  assert n >= 0;\ntel",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "magicdraw",
    name: "MagicDraw-compat",
    tier: "beta",
    ext: "mdzip",
    extensions: [".mdzip"],
    family: "plaintext",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n      <xmi:XMI xmi:version="2.5"\n        xmlns:xmi="http://www.omg.org/spec/XMI/20131001"\n        xmlns:uml="http://www.omg.org/spec/UML/20131001"\n        xmlns:uaf="http://www.omg.org/spec/UAF/1.2">\n        <uml:Model xmi:id="m_uaf" name="EnterpriseArch">\n          <packagedElement xmi:type="uml:Class" xmi:id="res_1" name="GroundStation"/>\n        </uml:Model>\n        <uaf:ResourcePerformer xmi:id="st_uaf_1" base_Class="res_1" criticality="DAL-A"/>\n      </xmi:XMI>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mcnp",
    name: "MCNP",
    tier: "beta",
    ext: "mcnp",
    extensions: [".mcnp"],
    family: "plaintext",
    defaultCode:
      "Godiva Bare U-235 Criticality Sphere\nC Block 1: Cell Cards\n1 1 -18.74 -1 IMP:N=1 VOL=2797.5 $ U-235 core\n2 0         1 IMP:N=0            $ Graveyard\n\nC Block 2: Surface Cards\n1 SO 8.741 $ Outer sphere radius (cm)\n\nC Block 3: Data Cards\nMODE N\nM1 92235.80c 0.9473 &\n     92238.80c 0.0527\nMT1 lwtr.01t\nKCODE 2000 1.0 10 50\nKSRC 0.0 0.0 0.0\nF4:N 1\nE4 0.1 1.0 14.0\nPHYS:N 20.0 0.0",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "melcor",
    name: "MELCOR",
    tier: "beta",
    ext: "mel",
    extensions: [".mel"],
    family: "plaintext",
    defaultCode:
      "! Sandia MELCOR 2.x PWR Severe Accident Deck\nMELGEN_INPUT\nTITLE 'PWR Station Blackout Benchmark'\n\nEXEC_INPUT\n  EXEC_TSTART 0.0\n  EXEC_TEND 100.0\n  EXEC_DT 0.05 1.0 1.0e-5\n\nCVH_INPUT\n  CV_ID 'RCS_Vessel' 100 NORMAL\n  CV_THR 1.55e7 580.0 0.4 0.6\n  CV_PAS 85.0 0.0 12.0\n  CV_NCG 'N2' 0.02\n\n  CV_ID 'Containment' 200 NORMAL\n  CV_THR 1.01325e5 310.0 0.0 0.1\n  CV_PAS 50000.0 0.0 40.0\n\nFL_INPUT\n  FL_ID 'LOCA_Break' 10\n  FL_FT 100 200 4.0 4.0\n  FL_GEO 0.08 1.5 1.0\n  FL_USL 1.8 2.2\n  FL_IC 0.0\n\nHS_INPUT\n  HS_ID 'Vessel_Wall' 1001 CYLINDRICAL\n  HS_GD 0.2 120.0 190320.0 21.5 530.0 7930.0\n  HS_LB 100 1500.0\n  HS_RB 200 50.0\n  HS_TEMP 570.0\n  HS_SRC 0.0\n\nCOR_INPUT\n  COR_RP 5 10 3.0e9\n  COR_ZDF 95000.0 340.0 600.0 4800.0 22000.0 100\n  COR_PWR 3.2e7 3.0e9\n  COR_OX ON URBANIC_HEIDRICK 4800.0 22000.0\n\nRN1_INPUT\n  RN1_CLS 1 'XE' 150.0 0.05\n  RN1_CLS 2 'CS' 120.0 0.02\n\nCF_INPUT\n  CF_ID 'Vessel_DP' 1 SUBTRACT\n  CF_SAI 1.0 0.0 0.0\n  CF_ARG CVH 100 P 1.0\n  CF_ARG CVH 200 P -1.0\n\nTF_INPUT\n  TF_ID 'Decay_Curve' 10 1.0 0.0\n  TF_TAB 0.0 1.0 100.0 0.5 1000.0 0.2\n\nMP_INPUT\n  MP_ID 'Fuel_Cp' 1 UO2 CP 310.0\n\nNCG_INPUT\n  NCG_ID 'H2' 1 2.01588 14307.0\n\nEND",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "molfile",
    name: "Molfile / SDF-compat",
    tier: "beta",
    ext: "mol",
    extensions: [".mol"],
    family: "plaintext",
    defaultCode:
      "Benzene\n  ModelScript\n\n  6  6  0  0  0  0  0  0  0  0999 V2000\n    1.2124    0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    1.2124   -0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    0.0000   -1.4000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n   -1.2124   -0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n   -1.2124    0.7000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n    0.0000    1.4000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\n  1  2  2  0  0  0  0\n  2  3  1  0  0  0  0\n  3  4  2  0  0  0  0\n  4  5  1  0  0  0  0\n  5  6  2  0  0  0  0\n  6  1  1  0  0  0  0\nM  END",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mps",
    name: "MPS-compat",
    tier: "beta",
    ext: "mps",
    extensions: [".mps"],
    family: "plaintext",
    defaultCode:
      "* Free-format MPS with all bound types\nNAME          ALLBOUNDS\nOBJSENSE\n  MAX\nROWS\n N  OBJ\n L  R1\n G  R2\n E  R3\nCOLUMNS\n    X_FREE    OBJ       2.5          R1        1.0\n    X_FIXED   OBJ       1.0          R1        1.0\n    X_MI      OBJ       -0.5         R2        1.0\n    X_PL      OBJ       3.0          R3        1.0\n    MARK0001  'MARKER'               'INTORG'\n    Y_BIN     OBJ       5.0          R1        2.0\n    Y_INT     OBJ       4.0          R2        1.5\n    MARK0002  'MARKER'               'INTEND'\nRHS\n    RHS1      R1        20.0         R2        5.0\n    RHS1      R3        10.0\nRANGES\n    RNG1      R1        6.0          R3        2.0\nBOUNDS\n FR BND1      X_FREE\n FX BND1      X_FIXED   3.5\n MI BND1      X_MI\n PL BND1      X_PL\n BV BND1      Y_BIN\n LI BND1      Y_INT     1\n UI BND1      Y_INT     8\nENDATA",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "nasa-cdf",
    name: "NASA CDF",
    tier: "beta",
    ext: "skt",
    extensions: [".skt"],
    family: "plaintext",
    defaultCode:
      '! THEMIS-A Fluxgate Magnetometer L2 Skeleton Table\n#header\n  CDF NAME: tha_l2_fgm_20250315.cdf\n  DATA ENCODING: NETWORK\n  MAJORITY: ROW_MAJOR\n  FORMAT: SINGLE\n  VERSION: 3.8.0\n\n#GLOBALattributes\n  "Project" 0: CDF_CHAR { "THEMIS" }\n  "Source_name" 0: CDF_CHAR { "THA>Themis Probe A" }\n  "Discipline" 0: CDF_CHAR { "Space Physics>Magnetospheric Science" }\n  "Data_type" 0: CDF_CHAR { "L2>Level 2 Science Data" }\n  "Descriptor" 0: CDF_CHAR { "FGM>Fluxgate Magnetometer" }\n\n#VARIABLEattributes\n  "DEPEND_0"\n  "UNITS"\n  "VALIDMIN"\n  "VALIDMAX"\n  "FILLVAL"\n  "VAR_TYPE"\n\n#variables\n  "EPOCH" CDF_EPOCH 1 0:[] T\n    "VAR_TYPE" CDF_CHAR { "support_data" }\n    "UNITS" CDF_CHAR { "ms" }\n    [0] = "2025-03-15T12:00:00.000Z"\n    [1] = "2025-03-15T12:00:01.000Z"\n    [2] = "2025-03-15T12:00:02.000Z"\n  .\n  "B_GSE" CDF_REAL4 1 1:[3] T T\n    "DEPEND_0" CDF_CHAR { "EPOCH" }\n    "UNITS" CDF_CHAR { "nT" }\n    "VALIDMIN" CDF_REAL4 { -65536.0, -65536.0, -65536.0 }\n    "VALIDMAX" CDF_REAL4 { 65536.0, 65536.0, 65536.0 }\n    "FILLVAL" CDF_REAL4 { -1.0e31 }\n    "VAR_TYPE" CDF_CHAR { "data" }\n    [0] = { 3.0, 4.0, 0.0 }\n    [1] = { 6.0, 8.0, 0.0 }\n    [2] = { 0.0, 0.0, 5.0 }\n  .\n#end',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "nec2",
    name: "NEC-2",
    tier: "beta",
    ext: "nec",
    extensions: [".nec"],
    family: "plaintext",
    defaultCode:
      "CM Half-Wave Dipole at 300 MHz\nCE\nGW 1 21 0 0 -0.25 0 0 0.25 0.001\nGE 0\nFR 0 1 0 0 300.0 0\nEX 0 1 11 0 1.0 0.0\nRP 0 37 1 1000 0 0 5 0\nEN",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "netcdf",
    name: "NetCDF",
    tier: "beta",
    ext: "cdl",
    extensions: [".cdl"],
    family: "plaintext",
    defaultCode:
      '// Unidata NetCDF Classic CF-1.8 Atmospheric Grid Example\nnetcdf atmos_grid {\ndimensions:\n  time = UNLIMITED ; // (2 currently)\n  lat = 2 ;\n  lon = 3 ;\nvariables:\n  double time(time) ;\n    time:units = "hours since 2026-01-01 00:00:00" ;\n    time:long_name = "forecast time" ;\n  float lat(lat) ;\n    lat:units = "degrees_north" ;\n    lat:long_name = "latitude" ;\n  float lon(lon) ;\n    lon:units = "degrees_east" ;\n    lon:long_name = "longitude" ;\n  float temperature(time, lat, lon) ;\n    temperature:units = "K" ;\n    temperature:long_name = "Air Temperature" ;\n    temperature:standard_name = "air_temperature" ;\n    temperature:_FillValue = -9999.f ;\n  short flag(lat) ;\n    flag:units = "1" ;\n    flag:long_name = "quality flag" ;\n  byte mask(lon) ;\n    mask:units = "1" ;\n    mask:long_name = "land sea mask" ;\n  int station_id ;\n    station_id:units = "1" ;\n    station_id:long_name = "WMO station identifier" ;\n  char station_name(lon) ;\n\n// global attributes:\n  :Conventions = "CF-1.8" ;\n  :title = "Atmospheric Forecast Slice" ;\n  :version = 1, 2 ;\ndata:\n  time = 0, 6 ;\n  lat = -10.0, 10.0 ;\n  lon = 0.0, 15.0, 30.0 ;\n  temperature =\n    280.5, 281.0, 282.5,\n    285.0, _, 287.0,\n    281.5, 282.0, 283.5,\n    286.0, 287.0, 288.0 ;\n  flag = 1s, 2s ;\n  mask = 0b, 1b, 1b ;\n  station_id = 72469 ;\n  station_name = "DEN" ;\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "nmea0183",
    name: "NMEA 0183",
    tier: "beta",
    ext: "nmea",
    extensions: [".nmea"],
    family: "plaintext",
    defaultCode: ");\n      assert.ok(schema.parameters.length >= 2,",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "obj",
    name: "OBJ / MTL (Wavefront-compat)",
    tier: "beta",
    ext: "obj",
    extensions: [".obj"],
    family: "plaintext",
    defaultCode:
      ");\n    assert.equal(metrics.eulerCharacteristic, 2);\n    assert.equal(metrics.isWatertight, true);\n    assert.equal(metrics.boundaryEdgeCount, 0);\n    assert.equal(metrics.nonManifoldEdgeCount, 0);\n\n    const bbox = computeBoundingBox(doc);\n    assert.deepEqual(bbox.min, [0, 0, 0]);\n    assert.deepEqual(bbox.max, [1, 1, 1]);\n    assert.deepEqual(bbox.center, [0.5, 0.5, 0.5]);\n    assert.ok(Math.abs(bbox.diagonal - Math.sqrt(3)) < 1e-12);\n\n    // Smooth vertex normals on cube corners should be unit length and point along (±1, ±1, ±1)/√3\n    const normals = computeSmoothVertexNormals(doc, tris);\n    assert.equal(normals.length, 8);\n    for (const [nx, ny, nz] of normals) {\n      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);\n      assert.ok(Math.abs(len - 1.0) < 1e-12,",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "plot3d",
    name: "PLOT3D",
    tier: "beta",
    ext: "xyz",
    extensions: [".xyz"],
    family: "plaintext",
    defaultCode: "# Comment line\n      1.5D-2  -2.0d+1  3*0.25\n      ! Another comment\n      4.0E0, 5",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "plscadd",
    name: "PLS-CADD-compat",
    tier: "pre-alpha",
    ext: "pol",
    extensions: [".pol"],
    family: "plaintext",
    defaultCode:
      "LINE Line_230kV voltage_kv=230 freq=60\nCONDUCTOR Drake_795 weight_n_per_m=16.0 r_ohm_per_km=0.072 gmr_m=0.0114 rated_tension_n=140000\nSTRUCTURE T101 station_m=0 x=0 y=0 z_base=100 height_m=30 phase_spacing_m=6.0\nSTRUCTURE T102 station_m=300 x=300 y=0 z_base=100 height_m=30 phase_spacing_m=6.0\nSPAN S1 from=T101 to=T102 conductor=Drake_795 tension_n=30000 min_clearance_m=8.0\nTERRAIN 150 0 102.5",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "powerworld",
    name: "PowerWorld-compat",
    tier: "pre-alpha",
    ext: "aux",
    extensions: [".aux"],
    family: "plaintext",
    defaultCode:
      '// 3-Bus IEEE Test Case in PowerWorld AUX format\nDATA (Bus, [BusNum, BusName, BusNomVolt, BusPUVolt, BusAngle, BusSlack])\n{\n  1 "Slack_138" 138.0 1.02 0.0 YES\n  2 "Gen_138"   138.0 1.01 2.5 NO\n  3 "Load_138"  138.0 0.98 -3.1 NO\n}\n\nDATA (Gen, [BusNum, GenID, GenStatus, GenMW, GenMVR, GenMWMax, GenMWMin, GenVoltSet])\n{\n  1 "1" Closed 150.0 25.0 300.0 10.0 1.02\n  2 "1" Closed 100.0 15.0 200.0  0.0 1.01\n}\n\nDATA (Load, [BusNum, LoadID, LoadStatus, LoadMW, LoadMVR])\n{\n  3 "1" Closed 245.0 40.0\n}\n\nDATA (Branch, [BusNumFrom, BusNumTo, LineCircuit, LineStatus, LineR, LineX, LineC, LineAMVA, LineXfmr])\n{\n  1 2 "1" Closed 0.01 0.05 0.02 250.0 NO\n  2 3 "1" Closed 0.02 0.08 0.03 250.0 NO\n  1 3 "1" Closed 0.015 0.06 0.01 200.0 YES\n}\n\nDATA (Contingency, [CTGName, CTGSkip])\n{\n  "L_1_3_OUT" NO\n}\n\nSCRIPT\n{\n  EnterMode(RUN);\n  SolvePowerFlow(RECTNEWT);\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "pypsa",
    name: "PYPSA",
    tier: "pre-alpha",
    ext: "pypsa",
    extensions: [".pypsa"],
    family: "plaintext",
    defaultCode:
      "network EU_Grid baseMva=100\nbus North v_nom=380 carrier=AC\nbus South v_nom=380 carrier=AC\ngenerator Wind_North bus=North carrier=wind p_nom=500 marginal_cost=0 capital_cost=1200\ngenerator Gas_South bus=South carrier=gas p_nom=400 marginal_cost=45 capital_cost=600\nload Load_South bus=South p_set=600\nline L_NS bus0=North bus1=South r=2.5 x=25.0 s_nom=800\nlink HVDC_NS bus0=North bus1=South p_nom=200 efficiency=0.97\nstorage_unit BESS_South bus=South p_nom=100 max_hours=4 efficiency_store=0.92 efficiency_dispatch=0.92 standing_loss=0.001",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "rinex",
    name: "RINEX v2",
    tier: "beta",
    ext: "obs",
    extensions: [".obs"],
    family: "plaintext",
    defaultCode:
      "     3.04           OBSERVATION DATA    M (MIXED)           RINEX VERSION / TYPE\nModelScript GNSS    20250101 000000 UTC                     PGM / RUN BY / DATE\nSTATION_01                                                  MARKER NAME\n  4000000.0000  1000000.0000  4800000.0000                  APPROX POSITION XYZ\nG    4 C1C L1C D1C S1C                                      SYS / # / OBS TYPES\n  2025     1     1     0     0    0.0000000     GPS         TIME OF FIRST OBS\n                                                            END OF HEADER\n> 2025 01 01 00 00  0.0000000  0  2\nG01  21456789.123   112754321.456       -1234.567          45.000\nG05  22123456.789   116258901.234        2345.678          42.500",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "rtds",
    name: "RTDS-compat",
    tier: "pre-alpha",
    ext: "dft",
    extensions: [".dft"],
    family: "plaintext",
    defaultCode:
      "CASE HVDC_HIL_Test\nTIME_STEP 50e-6\nFINISH_TIME 0.2\nFREQUENCY 60\nSUBSYSTEM 1\nCOMPONENT SOURCE SRC1 nodes=BUS1,0 V=138000\nCOMPONENT R R_LINE nodes=BUS1,BUS2 R=0.5\nCOMPONENT L L_LINE nodes=BUS2,BUS3 L=0.01\nCOMPONENT C C_SHUNT nodes=BUS3,0 C=1e-5",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "scale",
    name: "SCALE",
    tier: "beta",
    ext: "scale",
    extensions: [".scale"],
    family: "plaintext",
    defaultCode:
      "' PWR UO2 Pin Cell Benchmark\n=csas6\nPWR 3.5 wt% UO2 Pin Cell\nv7.1-252\nread comp\n  uo2 1 den=10.41 1.0 900.0 92235 3.5 92238 96.5 end\n  zirc4 3 den=6.56 1.0 600.0 end\n  h2o 2 den=0.72 1.0 580.0 end\nend comp\nread celldata\n  latticecell squarepitch pitch=1.26 2 fuelr=0.4096 1 cladr=0.475 3 end\nend celldata\nread param\n  npg=2000 gen=250 nsk=50\nend param\nread geom\n  global unit 1\n  cylinder 1 0.4096 182.88 -182.88\n  cylinder 2 0.4750 182.88 -182.88\n  cuboid 3 0.63 -0.63 0.63 -0.63 182.88 -182.88\n  media 1 1 1\n  media 3 1 2 -1\n  media 2 1 3 -2\n  boundary 3\nend geom\nread bounds\n  all=mirror\nend bounds\nend",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "sdl",
    name: "SDL-88",
    tier: "beta",
    ext: "sdl",
    extensions: [".sdl"],
    family: "plaintext",
    defaultCode:
      "/* Header comment */\n      SYSTEM OneShot;\n        SIGNAL Halt;\n        BLOCK B;\n          PROCESS P;\n            START;\n              NEXTSTATE Running;\n            STATE Running;\n              INPUT Halt;\n                /* Stop process */\n                STOP;\n            ENDSTATE Running;\n          ENDPROCESS P;\n        ENDBLOCK B;\n      ENDSYSTEM OneShot;",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "segy",
    name: "SEG-Y",
    tier: "beta",
    ext: "sgy",
    extensions: [".sgy"],
    family: "plaintext",
    defaultCode:
      "C 1 CLIENT: MODELSCRIPT GEOPHYSICS   COMPANY: EDITOR SEISMIC\nC 2 LINE: LINE-2025-01               AREA: OFFSHORE BASIN\nC 3 SURVEY: 2D MARINE REFLECTION     SAMPLE INTERVAL: 2000 US\nC 4 SAMPLES PER TRACE: 1500          DATA FORMAT: IEEE 32-BIT FLOAT\nC 5 TRACE SORT: CDP ENSEMBLE         POLARITY: SEG NORMAL\nC40 END TEXTUAL HEADER",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "simscript",
    name: "SIMSCRIPT-compat",
    tier: "beta",
    ext: "sim",
    extensions: [".sim"],
    family: "plaintext",
    defaultCode:
      "'' MODEL: PortHarborBerths\nPREAMBLE\n  TEMPORARY ENTITIES\n    EVERY SHIP HAS A TONNAGE AND BELONGS TO THE HARBOR.QUEUE\n  PERMANENT ENTITIES\n    EVERY PORT OWNS A HARBOR.QUEUE\n  PROCESSES\n    INCLUDE GENERATOR\n    INCLUDE SHIP\n  RESOURCES\n    EVERY BERTH\n  EVENT NOTICES\n    INCLUDE TIDE.SHIFT\n  DEFINE HARBOR.QUEUE AS A FIFO SET\n  DEFINE TOTAL.SHIPS AS AN INTEGER VARIABLE\n  TALLY MEAN.WAIT AS THE MEAN OF WAIT.TIME\n  ACCUMULATE AVG.BUSY.BERTHS AS THE MEAN OF N.X.BERTH\n  ACCUMULATE AVG.QUEUE.LEN AS THE MEAN OF N.Q.BERTH\nEND\n\nMAIN\n  CREATE EVERY BERTH(1)\n  LET U.BERTH = 3\n  ACTIVATE A GENERATOR NOW\n  SCHEDULE A TIDE.SHIFT IN 12.0 HOURS\n  START SIMULATION\nEND\n\nPROCESS GENERATOR\n  ACTIVATE A SHIP NOW\n  ACTIVATE A GENERATOR IN EXPONENTIAL.F(2.0, 1) HOURS\nEND\n\nPROCESS SHIP\n  FILE THIS SHIP IN HARBOR.QUEUE\n  REQUEST 1 BERTH\n  REMOVE FIRST SHIP FROM HARBOR.QUEUE\n  WORK EXPONENTIAL.F(4.0, 2) HOURS\n  RELINQUISH 1 BERTH\n  DESTROY THIS SHIP\nEND\n\nEVENT TIDE.SHIFT\n  PRINT TIDE SHIFTED\nEND",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "sinda",
    name: "SINDA-compat",
    tier: "beta",
    ext: "sin",
    extensions: [".sin"],
    family: "plaintext",
    defaultCode:
      'C  Spacecraft Thermal Panel Model\n$  Generated for SINDA parser verification\nHEADER OPTIONS DATA\n  TITLE = "Spacecraft Radiator Panel"\n  ABSZRO = 0.0\n  SIGMA = 5.670374419D-8\nHEADER NODE DATA, PANEL\n  1, 300.0, 500.0   $ diffusion node\n  2, 295.0, 0.0     $ arithmetic node\n  0, 290.0, 0.0     $ explicit zero arithmetic node\n  -100, 4.0, 0.0    $ deep space boundary node\nHEADER CONDUCTOR DATA, PANEL\n  10, 1, 2, 2.5     $ linear conduction W/K\n  -20, 2, 100, 0.85 $ radiation conductor (eps*A*F)\nHEADER SOURCE DATA, PANEL\n  1, 120.0          $ internal avionics dissipation (W)\nHEADER CONSTANTS DATA\n  TIMEO = 0.0, TIMEND = 1000.0, DTIMEI = 1.0\n  DRLXCA = 1.0E-6, NLOOP = 100\nHEADER ARRAY DATA\n  101, 0.0, 100.0, 200.0\n       300.0, 400.0\nHEADER EXECUTION\n  CALL STDSTL\n  CALL CRANKN\nHEADER VARIABLES 1\n  Q1 = 120.0\nHEADER VARIABLES 2\n  TAVG = 300.0\nHEADER OUTPUT CALLS\n  CALL TPRINT\nEND OF DATA',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "slam",
    name: "SLAM II-compat",
    tier: "beta",
    ext: "slam",
    extensions: [".slam"],
    family: "plaintext",
    defaultCode:
      "; Pritsker Tanker-Refinery Combined Discrete-Continuous Model\nGEN, PRITSKER, TANKER_REFINERY, 1/1/1979, 1;\nLIMITS, 4, 3, 100;\nCONTINUOUS, 2, 1, 0.01, 0.1, 0.1;\nINTLC, SS(1)=0.0, SS(2)=150.0, XX(1)=1.0, XX(2)=1.0;\nINITIALIZE, 0.0, 20.0;\n\n; Continuous tank & refinery equations\nDD(1) = 300.0 * XX(1) - 150.0 * XX(2);\nDD(2) = 150.0 * XX(2) - 100.0;\nSS(3) = SS(1) + SS(2);\n\nNETWORK;\n  RESOURCE/BERTH(1), 1;\n  GATE/PORT, OPEN, 2;\n  CREATE, EXPON(5.0), 0.0, 1, 10, 1; arrive every ~5 days\n  ARR   AWAIT(1), BERTH/1, , 1;\n        ASSIGN, XX(1)=1.0, 1;\n        ACTIVITY/1, 2.0, 1.0, DONE;\n  DONE  FREE, BERTH/1, 1;\n        CLOSE, PORT, 1;\n        OPEN, PORT, 1;\n        COLCT, INT(1), TIME IN SYSTEM, 1;\n        TERMINATE, 10;\n  DET1  DETECT, SS(1), XP, 150.0, 0.01, 1;\n        ASSIGN, XX(1)=0.0, 1;\n        TERMINATE;\nENDNETWORK;\nFIN;",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "sparql",
    name: "SPARQL",
    tier: "pre-alpha",
    ext: "rq",
    extensions: [".rq"],
    family: "plaintext",
    defaultCode:
      '},\n    object: { termType: "Literal", value: "A" },\n  },\n  {\n    subject: { termType: "NamedNode", value:',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "srec",
    name: "S-Record (SREC)-compat",
    tier: "beta",
    ext: "srec",
    extensions: [".srec"],
    family: "plaintext",
    defaultCode:
      "S00B00006D73782E737265637A\nS1130000204E7565766F204D5358204669726D7733\nS113001061726520496D6167652076312E30000081\nS9030000FC",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "stl",
    name: "STL (3D Mesh)-compat",
    tier: "beta",
    ext: "stl",
    extensions: [".stl"],
    family: "plaintext",
    defaultCode:
      "solid tetrahedron\n  facet normal 0.0 0.0 -1.0\n    outer loop\n      vertex 0.0 0.0 0.0\n      vertex 1.0 0.0 0.0\n      vertex 0.0 1.0 0.0\n    endloop\n  endfacet\n  facet normal 0.577 0.577 0.577\n    outer loop\n      vertex 1.0 0.0 0.0\n      vertex 0.0 1.0 0.0\n      vertex 0.0 0.0 1.0\n    endloop\n  endfacet\nendsolid tetrahedron",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "trasys",
    name: "TRASYS",
    tier: "beta",
    ext: "tra",
    extensions: [".tra"],
    family: "plaintext",
    defaultCode:
      "C Classic NASA TRASYS Thermal Radiation Deck\nHEADER OPTIONS DATA\n  TITLE = Spacecraft Radiator Panel Test\n  MODEL = LEO_TEST_SAT\n  UNITS = SI\n  RAYS = 5000 $ Monte Carlo ray count\n\nHEADER SURFACE DATA\nC Primary radiator rectangle with White Paint Z-93\n  S RAD1 RECTANGLE W=2.0 H=1.5 NODE=101 PROP=WHITE_PAINT_Z93 ACTIVE=TOP SHADE=YES\n    TX=0.0 TY=0.0 TZ=0.5 ROTX=0 ROTY=0 ROTZ=90\nC Circular baffle disk\n  S BAF1 DISK R=0.8 NODE=102 PROP=0.96, 0.90 ACTIVE=BOTH SHADE=YES TZ=1.5\nC Cylindrical bus\n  BUS1 CYLINDER R=0.6 L=1.8 NODE=103 PROP=SILVER_TEFLON ACTIVE=TOP SHADE=YES\nC Conical adapter\n  ADAPT1 CONE R1=0.6 R2=0.3 L=0.5 NODE=104 PROP=0.25, 0.03 ACTIVE=TOP\nC Spherical sensor head\n  SPH1 SPHERE R=0.25 NODE=105 PROP=BLACK_PAINT ACTIVE=TOP TZ=2.2\nC Paraboloid high-gain antenna\n  HGA1 PARABOLOID R=1.2 F=0.6 NODE=106 PROP=0.20, 0.80 ACTIVE=TOP TX=2.0\nC Triangular solar baffle polygon\n  POLY1 POLYGON (0, 0, 0) (1, 0, 0) (0.5, 1, 0) NODE=107 PROP=GOLD_KAPTON ACTIVE=TOP\n\nHEADER ORBIT DATA\n  PLANET = EARTH\n  ALTITUDE = 400.0 $ ISS-like LEO altitude (km)\n  BETA = 23.5\n  SOLAR = 1361.0\n  ALBEDO = 0.30\n  PLANETIR = 237.0\n\nHEADER OPERATIONS DATA\n  FFCAL\n  CALL RKCAL(EPS=0.001)\n  QCAL\n\nEND OF DATA",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "trnsys",
    name: "TRNSYS-compat",
    tier: "beta",
    ext: "dck",
    extensions: [".dck"],
    family: "plaintext",
    defaultCode:
      '* TRNSYS Solar Domestic Hot Water System\nVERSION 18\nCONSTANTS 3\n  START = 0\n  STOP = 24\n  STEP = 0.25\n\nSIMULATION START STOP STEP ! 24-hour transient run\nTOLERANCES 0.001 0.001\nLIMITS 30 30 30\nDFQ 1\nWIDTH 80\nNOLIST\nMAP\n\nEQUATIONS 2\n  AREA_COL = 4.0\n  FLOW_COL = AREA_COL * 50.0\n\nUNIT 1 TYPE 15 Weather\nPARAMETERS 5\n  20.0 5.0 2880.0 6.0 18.0\n\nUNIT 2 TYPE 1 Collector\nPARAMETERS 5\n  AREA_COL 4.19 0.75 15.0 0.0\nINPUTS 4\n  3,1  0,0  1,1  1,2\n  20.0 FLOW_COL 20.0 0.0\n\nUNIT 3 TYPE 4 StorageTank\nPARAMETERS 6\n  0.30 4.19 1000.0 1.5 1.5 3\nINPUTS 5\n  2,1  2,2  0,0  0,0  1,1\n  20.0 0.0 15.0 0.0 20.0\nDERIVATIVES 3\n  20.0 20.0 20.0\n\nUNIT 4 TYPE 25 Printer\nPARAMETERS 4\n  1.0 0.0 24.0 30\nINPUTS 2\n  2,1  3,6\n  0.0 0.0\n\nASSIGN "solar_dhw.out" 30\nEND',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "usgs-dem",
    name: "USGS DEM",
    tier: "beta",
    ext: "dem",
    extensions: [".dem"],
    family: "plaintext",
    defaultCode:
      "MT RAINIER EAST, WA                     1   1 0  10  10  4 0.300000000000000D+02 0.300000000000000D+02 0.000000000000000D+00\n    1   1   1   1   1   2   0   2   1440.000000   4392.000000",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "verilog",
    name: "Verilog-compat",
    tier: "beta",
    ext: "v",
    extensions: [".v"],
    family: "plaintext",
    defaultCode:
      "// 4-bit ALU module\n      /* Multi-line\n         block comment */\n      module alu4 #(parameter WIDTH = 4) (\n        input [3:0] a,\n        input [3:0] b,\n        input [2:0] op,\n        output reg [3:0] y,\n        output wire zero\n      );\n        localparam ADD = 3'b000;\n        assign zero = (y == 4'h0);\n        always @(*) begin\n          case (op)\n            3'b000: y = a + b;\n            3'b001: y = a - b;\n            default: y = 4'b0000;\n          endcase\n        end\n      endmodule",
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "vhdl",
    name: "VHDL",
    tier: "beta",
    ext: "vhd",
    extensions: [".vhd", ".vhdl"],
    family: "plaintext",
    defaultCode:
      "-- VHDL header comment\nlibrary ieee;\nuse ieee.std_logic_1164.all;\n-- edge check: clk'event and clk = '1'\nsignal bus_a : std_logic_vector(7 downto 0) := X\"A5\";",
    supportsDiagram: true,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "asam-osi",
    name: "ASAM OSI",
    tier: "alpha",
    ext: "osi",
    extensions: [".osi", ".osi.json"],
    family: "plaintext",
    defaultCode: `{
  "version": { "versionMajor": 3, "versionMinor": 6, "versionPatch": 0 },
  "timestamp": { "seconds": 0, "nanos": 0 },
  "hostVehicleId": 1,
  "lanes": [{ "id": 1 }],
  "movingObjects": [
    {
      "id": 1,
      "type": "CAR",
      "base": {
        "dimension": { "length": 4.5, "width": 2.0, "height": 1.5 },
        "position": { "x": 5.0, "y": 0.0, "z": 0.0 },
        "velocity": { "x": 22.0, "y": 0.0, "z": 0.0 }
      }
    }
  ]
}
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "can-dbc",
    name: "CAN DBC-compat",
    tier: "alpha",
    ext: "dbc",
    extensions: [".dbc"],
    family: "plaintext",
    defaultCode: `VERSION ""
BU_: ECU1 ECU2

BO_ 300 VehicleDynamics: 8 ECU1
 SG_ VehicleSpeed : 0|16@1+ (0.1,0) [0|6553.5] "km/h" ECU2
 SG_ YawRate : 16|12@1- (0.05,-100) [-102.4|102.35] "deg/s" ECU2
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mcap",
    name: "MCAP (ROS 2)",
    tier: "alpha",
    ext: "mcap",
    extensions: [".mcap"],
    family: "plaintext",
    defaultCode: `{
  "profile": "ros2",
  "channels": [
    { "id": 1, "topic": "/odom", "schema": "nav_msgs/msg/Odometry" },
    { "id": 2, "topic": "/imu/data", "schema": "sensor_msgs/msg/Imu" }
  ]
}
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mdf4",
    name: "ASAM MDF4",
    tier: "alpha",
    ext: "mf4",
    extensions: [".mf4", ".mdf"],
    family: "plaintext",
    defaultCode: `# ASAM MDF4 Measurement Container Descriptor
MDF4_HEADER version="4.11"
  CHANNEL_GROUP "Powertrain_100Hz"
    CN "EngineSpeed" unit="rpm" type="FLOAT64"
    CN "Torque" unit="Nm" type="FLOAT64"
  END_CHANNEL_GROUP
`,
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ifc",
    name: "IFC (ISO 16739)",
    tier: "alpha",
    ext: "ifc",
    extensions: [".ifc", ".ifcspf"],
    family: "step",
    defaultCode:
      "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');\nFILE_NAME('SimpleBuilding.ifc','2026-12-06T00:00:00',('Architect'),('ModelScript AEC'),'IfcEngine 4.0','ModelScript','');\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',#2,'SimpleBuilding',$,$,$,$,(#10),#15);\n#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);\n#3=IFCPERSONANDORGANIZATION(#4,#5,$);\n#4=IFCPERSON($,'Architect','ModelScript',$,$,$,$,$);\n#5=IFCORGANIZATION($,'ModelScript AEC',$,$,$);\n#6=IFCAPPLICATION(#5,'1.0','ModelScript','MSX-IFC');\n#10=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#11,$);\n#11=IFCAXIS2PLACEMENT3D(#12,$,$);\n#12=IFCCARTESIANPOINT((0.,0.,0.));\n#13=IFCDIRECTION((0.,0.,1.));\n#15=IFCUNITASSIGNMENT((#16,#17,#18));\n#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);\n#17=IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.);\n#18=IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.);\n#20=IFCSITE('1YvctVUKr0kugbFTf53O9B',#2,'MainSite',$,$,#21,$,$,.ELEMENT.,$,$,$,$,$);\n#21=IFCLOCALPLACEMENT($,#11);\n#22=IFCBUILDING('2YvctVUKr0kugbFTf53O9C',#2,'OfficeBuilding',$,$,#23,$,$,.ELEMENT.,$,$,$);\n#23=IFCLOCALPLACEMENT(#21,#11);\n#24=IFCBUILDINGSTOREY('3YvctVUKr0kugbFTf53O9D',#2,'Ground Floor',$,$,#25,$,$,.ELEMENT.,0.0);\n#25=IFCLOCALPLACEMENT(#23,#11);\n#30=IFCRELAGGREGATES('5YvctVUKr0kugbFTf53O9F',#2,$,$,#1,(#20));\n#31=IFCRELAGGREGATES('6YvctVUKr0kugbFTf53O9G',#2,$,$,#20,(#22));\n#32=IFCRELAGGREGATES('7YvctVUKr0kugbFTf53O9H',#2,$,$,#22,(#24));\n#40=IFCSPACE('0Space1010000000000001',#2,'Office_101',$,$,#41,#42,'Office 101',.ELEMENT.,.INTERNAL.,0.0);\n#41=IFCLOCALPLACEMENT(#25,#11);\n#42=IFCPRODUCTDEFINITIONSHAPE($,$,(#45));\n#45=IFCSHAPEREPRESENTATION(#10,'Body','SweptSolid',(#46));\n#46=IFCEXTRUDEDAREASOLID(#47,#11,#13,3.0);\n#47=IFCRECTANGLEPROFILEDEF(.AREA.,'Office101Profile',#48,6.0,5.0);\n#48=IFCAXIS2PLACEMENT2D(#49,$);\n#49=IFCCARTESIANPOINT((0.,0.));\nENDSEC;\nEND-ISO-10303-21;",
    supportsDiagram: true,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "cidoc-crm",
    name: "CIDOC-CRM",
    tier: "alpha",
    ext: "crm",
    extensions: [".crm", ".cidoc"],
    family: "owl2",
    defaultCode:
      '// Cultural heritage provenance example: Leonardo da Vinci and the Mona Lisa\nprefix crm: <http://www.cidoc-crm.org/cidoc-crm/>;\nprefix ex: <https://example.org/louvre/>;\n\ntimespan ts_birth_leonardo edtf "1452-04-15";\ntimespan ts_death_leonardo edtf "1519-05-02";\ntimespan ts_mona_creation edtf "1503/1519";\n\nentity leonardo : E21_Person {\n  label: "Leonardo da Vinci";\n  note: "Italian Renaissance polymath";\n}\n\nentity birth_leonardo : E67_Birth {\n  timespan: ts_birth_leonardo;\n}\n\nentity death_leonardo : E69_Death {\n  timespan: ts_death_leonardo;\n}\n\nentity mona_lisa : E22_Human-Made_Object {\n  label: "Mona Lisa";\n  note: "Oil on poplar panel, Mus\u00e9e du Louvre";\n}\n\nentity prod_mona_lisa : E12_Production {\n  label: "Painting of the Mona Lisa";\n  timespan: ts_mona_creation;\n}\n\nentity florence : E53_Place {\n  label: "Florence";\n}\n\ntriple birth_leonardo P98_brought_into_life leonardo;\ntriple death_leonardo P100_was_death_of leonardo;\ntriple prod_mona_lisa P14_carried_out_by leonardo;\ntriple prod_mona_lisa P108_has_produced mona_lisa;\ntriple prod_mona_lisa P7_took_place_at florence;',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "conllu",
    name: "CoNLL-U",
    tier: "alpha",
    ext: "conllu",
    extensions: [".conllu"],
    family: "plaintext",
    defaultCode:
      "# newdoc id = sample-doc\n# sent_id = s1\n# text = They can't buy books.\n1\tThey\tthey\tPRON\tPRP\tCase=Nom|Number=Plur|Person=3|PronType=Prs\t4\tnsubj\t_\t_\n2-3\tcan't\t_\t_\t_\t_\t_\t_\t_\t_\n2\tcan\tcan\tAUX\tMD\tVerbForm=Fin\t4\taux\t_\t_\n3\tn't\tnot\tPART\tRB\tPolarity=Neg\t4\tadvmod\t_\t_\n4\tbuy\tbuy\tVERB\tVB\tVerbForm=Inf\t0\troot\t_\t_\n4.1\tpurchase\tpurchase\tVERB\tVB\t_\t_\t_\t_\t_\n5\tbooks\tbook\tNOUN\tNNS\tNumber=Plur\t4\tobj\t_\tSpaceAfter=No\n6\t.\t.\tPUNCT\t.\t_\t4\tpunct\t_\t_\n\n# sent_id = s2\n# Free comment explaining second sentence\n# text = Read well!\n1\tRead\tread\tVERB\tVB\tMood=Imp|VerbForm=Fin\t0\troot\t_\t_\n2\twell\twell\tADV\tRB\tDegree=Pos\t1\tadvmod\t_\tSpaceAfter=No\n3\t!\t!\tPUNCT\t.\t_\t1\tpunct\t_\t_",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "tei",
    name: "TEI P5 / EpiDoc",
    tier: "alpha",
    ext: "tei",
    extensions: [".tei", ".epidoc.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<TEI xmlns="http://www.tei-c.org/ns/1.0">\n  <teiHeader>\n    <fileDesc>\n      <titleStmt>\n        <title>Dedication to Apollo from Delphi (IG IX,1 12)</title>\n      </titleStmt>\n      <publicationStmt>\n        <p>EpiDoc sample inscription for ModelScript TEI parser</p>\n      </publicationStmt>\n      <sourceDesc>\n        <msDesc>\n          <msIdentifier xml:id="stone-delphi">\n            <placeName ref="#delphi">Delphi</placeName>\n          </msIdentifier>\n        </msDesc>\n      </sourceDesc>\n    </fileDesc>\n  </teiHeader>\n  <text>\n    <body>\n      <div type="edition" xml:lang="grc">\n        <ab>\n          <lb n="1"/><persName xml:id="nikias" ref="#nikias">\u039d\u03b9\u03ba\u03af\u03b1\u03c2</persName> <supplied reason="lost">\u1f00\u03bd\u03ad</supplied>\u03b8\u03b7\u03ba\u03b5\u03bd\n          <lb n="2"/><placeName xml:id="delphi" ref="#delphi">\u0394\u03b5\u03bb\u03c6\u03bf\u1fd6\u03c2</placeName>\n          <lb n="3"/><date when="-0450">fifth century BCE</date> <gap reason="lost" quantity="4" unit="character"/>\n        </ab>\n      </div>\n    </body>\n  </text>\n</TEI>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mei",
    name: "MEI XML",
    tier: "alpha",
    ext: "mei",
    extensions: [".mei"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<mei xmlns="http://www.music-encoding.org/ns/mei">\n  <meiHead>\n    <fileDesc>\n      <titleStmt>\n        <title>Two-Voice Counterpoint Sample</title>\n      </titleStmt>\n      <pubStmt/>\n    </fileDesc>\n  </meiHead>\n  <music>\n    <body>\n      <mdiv>\n        <score>\n          <scoreDef meter.count="4" meter.unit="4">\n            <staffGrp>\n              <staffDef n="1" lines="5" clef.shape="G" clef.line="2"/>\n              <staffDef n="2" lines="5" clef.shape="F" clef.line="4"/>\n            </staffGrp>\n          </scoreDef>\n          <section>\n            <measure n="1">\n              <staff n="1">\n                <layer n="1">\n                  <note pname="c" oct="5" dur="4" dots="1"/>\n                  <note pname="b" oct="4" dur="8"/>\n                  <beam>\n                    <note pname="a" oct="4" dur="8"/>\n                    <note pname="g" oct="4" dur="8"/>\n                  </beam>\n                  <rest dur="4"/>\n                </layer>\n              </staff>\n              <staff n="2">\n                <layer n="1">\n                  <chord dur="2">\n                    <note pname="c" oct="3"/>\n                    <note pname="e" oct="3"/>\n                    <note pname="g" oct="3"/>\n                  </chord>\n                  <app>\n                    <lem>\n                      <note pname="f" oct="3" dur="2"/>\n                    </lem>\n                    <rdg>\n                      <note pname="d" oct="3" dur="2"/>\n                    </rdg>\n                  </app>\n                </layer>\n              </staff>\n            </measure>\n          </section>\n        </score>\n      </mdiv>\n    </body>\n  </music>\n</mei>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "dexpi",
    name: "DEXPI / Proteus XML",
    tier: "pre-alpha",
    ext: "dexpi",
    extensions: [".dexpi", ".pid.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<PlantModel ID="Plant_Unit_100" Name="ReactorFeedUnit">\n  <PlantInformation Application="ModelScriptDEXPI" SchemaVersion="1.3" Discipline="Process"/>\n  <Equipment ID="EQ_P101" TagName="P-101" ComponentClass="CentrifugalPump">\n    <GenericAttributes Number="2">\n      <GenericAttribute Name="DesignPressure" Value="6.5" Units="bar"/>\n      <GenericAttribute Name="DesignTemperature" Value="85" Units="degC"/>\n    </GenericAttributes>\n    <Nozzle ID="NZ_P101_S" TagName="N1" ComponentClass="Nozzle"/>\n    <Nozzle ID="NZ_P101_D" TagName="N2" ComponentClass="Nozzle"/>\n  </Equipment>\n  <Equipment ID="EQ_R101" TagName="R-101" ComponentClass="ChemicalReactor">\n    <GenericAttributes Number="2">\n      <GenericAttribute Name="DesignPressure" Value="4.0" Units="bar"/>\n      <GenericAttribute Name="Volume" Value="12.5" Units="m3"/>\n    </GenericAttributes>\n    <Nozzle ID="NZ_R101_IN" TagName="N3" ComponentClass="Nozzle"/>\n  </Equipment>\n  <PipingNetworkSystem ID="PNS_100" TagName="100-P-001" FluidCode="ProcessWater">\n    <PipingNetworkSegment ID="SEG_100_1" TagName="100-P-001-A" ComponentClass="PipingNetworkSegment">\n      <GenericAttributes Number="2">\n        <GenericAttribute Name="NominalDiameter" Value="80" Units="mm"/>\n        <GenericAttribute Name="DesignFlow" Value="25.0" Units="m3/h"/>\n      </GenericAttributes>\n      <Connection FromID="NZ_P101_D" ToID="NZ_R101_IN"/>\n    </PipingNetworkSegment>\n  </PipingNetworkSystem>\n  <ProcessInstrument ID="PI_101" TagName="PT-101" ComponentClass="PressureTransmitter" ProcessEquipmentRef="EQ_R101"/>\n</PlantModel>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "batchml",
    name: "ISA-88 BatchML",
    tier: "pre-alpha",
    ext: "batchml",
    extensions: [".batchml", ".b2mml.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<BatchInformation>\n  <MasterRecipe>\n    <ID>MR_Polymer_01</ID>\n    <Version>1.2</Version>\n    <Header><ProductName>PolyesterResin_A</ProductName></Header>\n    <EquipmentRequirement>\n      <ID>ER_REACTOR_1</ID>\n      <UnitClass>JacketedReactor</UnitClass>\n    </EquipmentRequirement>\n    <Formula>\n      <Parameter>\n        <ID>TargetTempC</ID>\n        <Value><ValueString>85.0</ValueString><UnitOfMeasure>degC</UnitOfMeasure></Value>\n      </Parameter>\n    </Formula>\n    <ProcedureLogic>\n      <Step><ID>S_BEGIN</ID><RecipeElementType>Begin</RecipeElementType><Duration>1</Duration></Step>\n      <Step><ID>S_CHARGE</ID><RecipeElementType>Phase</RecipeElementType><EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID><Duration>30</Duration></Step>\n      <Step><ID>S_REACT</ID><RecipeElementType>Phase</RecipeElementType><EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID><Duration>120</Duration></Step>\n      <Transition><ID>T_1</ID><FromStepID>S_BEGIN</FromStepID><ToStepID>S_CHARGE</ToStepID><Condition>Ready == true</Condition></Transition>\n      <Transition><ID>T_2</ID><FromStepID>S_CHARGE</FromStepID><ToStepID>S_REACT</ToStepID><Condition>Level >= 0.8</Condition></Transition>\n    </ProcedureLogic>\n  </MasterRecipe>\n</BatchInformation>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "dwsim",
    name: "DWSIM",
    tier: "pre-alpha",
    ext: "dwsim.xml",
    extensions: [".dwxmz", ".dwsim.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="utf-8"?>\n<DWSIM_Simulation_Data>\n  <GeneralInfo><SimulationName>WaterHeaterTrain</SimulationName></GeneralInfo>\n  <Compounds>\n    <Compound><Name>Water</Name><Molar_Weight>18.01528</Molar_Weight></Compound>\n  </Compounds>\n  <PropertyPackages>\n    <PropertyPackage><UniqueID>PP_SRK</UniqueID><ComponentName>SteamTables</ComponentName></PropertyPackage>\n  </PropertyPackages>\n  <SimulationObjects>\n    <SimulationObject>\n      <Name>FEED-1</Name><Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type><PropertyPackage>PP_SRK</PropertyPackage>\n      <Temperature>298.15</Temperature><Pressure>101325</Pressure><MassFlow>2.5</MassFlow>\n    </SimulationObject>\n    <SimulationObject>\n      <Name>HX-101</Name><Type>DWSIM.UnitOperations.UnitOperations.Heater</Type><PropertyPackage>PP_SRK</PropertyPackage>\n      <DeltaP>5000</DeltaP>\n      <InletStreams><StreamRef ID="FEED-1"/></InletStreams>\n      <OutletStreams><StreamRef ID="PROD-1"/></OutletStreams>\n    </SimulationObject>\n    <SimulationObject>\n      <Name>PROD-1</Name><Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type><PropertyPackage>PP_SRK</PropertyPackage>\n      <Temperature>302.93</Temperature><Pressure>96325</Pressure><MassFlow>2.5</MassFlow>\n    </SimulationObject>\n  </SimulationObjects>\n  <Connections>\n    <Connection FromID="FEED-1" ToID="HX-101" StreamID="FEED-1" Kind="material"/>\n    <Connection FromID="HX-101" ToID="PROD-1" StreamID="PROD-1" Kind="material"/>\n  </Connections>\n</DWSIM_Simulation_Data>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "thermoml",
    name: "ThermoML",
    tier: "pre-alpha",
    ext: "thermoml",
    extensions: [".thermoml", ".tml.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<DataReport xmlns="http://www.iupac.org/namespaces/ThermoML">\n  <Version><nVersionMajor>2</nVersionMajor><nVersionMinor>0</nVersionMinor></Version>\n  <Compound><RegNum><nOrgNum>1</nOrgNum></RegNum><sCommonName>water</sCommonName><sFormulaMolec>H2O</sFormulaMolec></Compound>\n  <Compound><RegNum><nOrgNum>2</nOrgNum></RegNum><sCommonName>ethanol</sCommonName><sFormulaMolec>C2H6O</sFormulaMolec></Compound>\n  <PureOrMixtureData>\n    <nPureOrMixtureDataNumber>1</nPureOrMixtureDataNumber>\n    <Component><RegNum><nOrgNum>1</nOrgNum></RegNum></Component>\n    <Component><RegNum><nOrgNum>2</nOrgNum></RegNum></Component>\n    <Property><nPropNumber>1</nPropNumber><ePropName>Mass density, kg/m3</ePropName></Property>\n    <Variable><nVarNumber>1</nVarNumber><eTemperature>Temperature, K</eTemperature></Variable>\n    <Variable><nVarNumber>2</nVarNumber><ePressure>Pressure, kPa</ePressure></Variable>\n    <NumValues>\n      <VariableValue><nVarNumber>1</nVarNumber><nVarValue>298.15</nVarValue></VariableValue>\n      <VariableValue><nVarNumber>2</nVarNumber><nVarValue>101.325</nVarValue></VariableValue>\n      <PropertyValue><nPropNumber>1</nPropNumber><nPropValue>935.2</nPropValue><nCombUncertAssessNum>0.4</nCombUncertAssessNum></PropertyValue>\n    </NumValues>\n  </PureOrMixtureData>\n</DataReport>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lammps",
    name: "LAMMPS",
    tier: "pre-alpha",
    ext: "lmp",
    extensions: [".lmp", ".lammps", ".in"],
    family: "ini",
    defaultCode:
      "# Lennard-Jones Fluid NVT Simulation\nunits           lj\natom_style      atomic\nboundary        p p p\n\nlattice         fcc 0.8442\nregion          box block 0 10 0 10 0 10\ncreate_box      1 box\ncreate_atoms    1 box\nmass            1 1.0\n\nvelocity        all create 1.44 87287 loop geom\npair_style      lj/cut 2.5\npair_coeff      1 1 1.0 1.0 2.5\n\nfix             1 all nvt temp 1.44 1.44 0.5\ntimestep        0.005\nthermo          100\nthermo_style    custom step temp press ke pe etotal\nrun             1000",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gromacs",
    name: "GROMACS",
    tier: "pre-alpha",
    ext: "mdp",
    extensions: [".mdp", ".top", ".itp"],
    family: "ini",
    defaultCode:
      "; GROMACS Production NPT MD Parameters\nintegrator      = md\ndt              = 0.002\nnsteps          = 50000\nconstraints     = h-bonds\ncoulombtype     = PME\nrcoulomb        = 1.0\nrvdw            = 1.0\ntcoupl          = V-rescale\ntc-grps         = Protein Non-Protein\ntau_t           = 0.1 0.1\nref_t           = 300 300\npcoupl          = Parrinello-Rahman\ntau_p           = 2.0\nref_p           = 1.0\ncompressibility = 4.5e-5",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "inchi",
    name: "InChI / SMARTS / SMIRKS",
    tier: "pre-alpha",
    ext: "inchi",
    extensions: [".inchi", ".smarts", ".smirks"],
    family: "plaintext",
    defaultCode:
      "// Ethanol, Ammonium, and Phenol SMARTS + Amide Coupling SMIRKS\nInChI=1S/C2H6O/c1-2-3/h3H,2H2,1H3 Ethanol\nInChIKey=LFQSCWFLJHTTHZ-UHFFFAOYSA-N\nInChI=1S/H3N/h1H3/p+1 Ammonium\n[#6]1:[#6]:[#6]:[#6]:[#6]:[#6]:1 BenzeneSMARTS\n[C:1](=[O:2])[OH:3].[NH2:4]>>[C:1](=[O:2])[NH:4].[OH2:3] AmideCoupling",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "pharmml",
    name: "PharmML",
    tier: "pre-alpha",
    ext: "pharmml",
    extensions: [".pharmml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<PharmML xmlns="http://www.pharmml.org/pharmml/0.8/PharmML" writtenVersion="0.8.1">\n  <ct:Name>OneCompOralPK</ct:Name>\n  <ModelDefinition id="OneCompOralPK">\n    <VariabilityModel blkId="vm_param" type="parameterVariability"><Level symbId="indiv"/></VariabilityModel>\n    <ParameterModel blkId="pm">\n      <PopulationParameter symbId="KA"><ct:Assign><ct:Real>1.2</ct:Real></ct:Assign></PopulationParameter>\n      <PopulationParameter symbId="CL"><ct:Assign><ct:Real>5.0</ct:Real></ct:Assign></PopulationParameter>\n      <PopulationParameter symbId="V"><ct:Assign><ct:Real>40.0</ct:Real></ct:Assign></PopulationParameter>\n    </ParameterModel>\n    <StructuralModel blkId="sm">\n      <DerivativeVariable symbId="Ad" symbolType="real">\n        <ct:Assign><math:Uniop op="minus"><math:Binop op="times"><ct:SymbRef symbIdRef="KA"/><ct:SymbRef symbIdRef="Ad"/></math:Binop></math:Uniop></ct:Assign>\n        <ct:InitialCondition><ct:InitialValue><ct:Assign><ct:Real>100.0</ct:Real></ct:Assign></ct:InitialValue></ct:InitialCondition>\n      </DerivativeVariable>\n      <DerivativeVariable symbId="Ac" symbolType="real">\n        <ct:Assign><math:Binop op="minus"><math:Binop op="times"><ct:SymbRef symbIdRef="KA"/><ct:SymbRef symbIdRef="Ad"/></math:Binop><math:Binop op="times"><math:Binop op="divide"><ct:SymbRef symbIdRef="CL"/><ct:SymbRef symbIdRef="V"/></math:Binop><ct:SymbRef symbIdRef="Ac"/></math:Binop></math:Binop></ct:Assign>\n        <ct:InitialCondition><ct:InitialValue><ct:Assign><ct:Real>0.0</ct:Real></ct:Assign></ct:InitialValue></ct:InitialCondition>\n      </DerivativeVariable>\n    </StructuralModel>\n  </ModelDefinition>\n</PharmML>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mmcif",
    name: "PDBx / mmCIF",
    tier: "pre-alpha",
    ext: "mmcif",
    extensions: [".mmcif"],
    family: "plaintext",
    defaultCode:
      "data_1DEMO\n_entry.id   1DEMO\n\nloop_\n_entity.id\n_entity.type\n_entity.pdbx_description\n1 polymer 'Alanine Dipeptide'\n\nloop_\n_chem_comp.id\n_chem_comp.name\nALA ALANINE\nGLY GLYCINE\n\nloop_\n_struct_asym.id\n_struct_asym.entity_id\nA 1\n\nloop_\n_atom_site.group_PDB\n_atom_site.id\n_atom_site.type_symbol\n_atom_site.label_atom_id\n_atom_site.label_comp_id\n_atom_site.label_asym_id\n_atom_site.label_entity_id\n_atom_site.label_seq_id\n_atom_site.Cartn_x\n_atom_site.Cartn_y\n_atom_site.Cartn_z\n_atom_site.occupancy\n_atom_site.B_iso_or_equiv\nATOM 1 N N  ALA A 1 1  0.000  0.000  0.000 1.00 12.50\nATOM 2 C CA ALA A 1 1  1.458  0.000  0.000 1.00 11.20\nATOM 3 C C  GLY A 1 2  2.009  1.420  0.000 1.00 10.80\nATOM 4 O O  GLY A 1 2  1.280  2.400  0.000 1.00 13.10",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cobra",
    name: "COBRA / Escher",
    tier: "pre-alpha",
    ext: "cobra.json",
    extensions: [".cobra.json", ".escher.json", ".cobra", ".escher"],
    family: "json",
    defaultCode:
      '{\n  "id": "e_coli_glycolysis_core",\n  "compartments": { "c": "cytosol", "e": "extracellular space" },\n  "metabolites": [\n    { "id": "glc__D_e", "name": "D-Glucose", "compartment": "e", "formula": "C6H12O6", "charge": 0 },\n    { "id": "glc__D_c", "name": "D-Glucose", "compartment": "c", "formula": "C6H12O6", "charge": 0 },\n    { "id": "g6p_c", "name": "D-Glucose 6-phosphate", "compartment": "c", "formula": "C6H11O9P", "charge": -2 },\n    { "id": "atp_c", "name": "ATP", "compartment": "c", "formula": "C10H12N5O13P3", "charge": -4 },\n    { "id": "adp_c", "name": "ADP", "compartment": "c", "formula": "C10H12N5O10P2", "charge": -3 }\n  ],\n  "reactions": [\n    { "id": "EX_glc__D_e", "metabolites": { "glc__D_e": -1 }, "lower_bound": -10.0, "upper_bound": 1000.0, "objective_coefficient": 0.0 },\n    { "id": "GLCt2", "metabolites": { "glc__D_e": -1, "glc__D_c": 1 }, "lower_bound": 0.0, "upper_bound": 1000.0, "objective_coefficient": 0.0, "gene_reaction_rule": "b2943" },\n    { "id": "HEX1", "metabolites": { "glc__D_c": -1, "atp_c": -1, "g6p_c": 1, "adp_c": 1 }, "lower_bound": 0.0, "upper_bound": 1000.0, "objective_coefficient": 1.0, "gene_reaction_rule": "b2388" }\n  ],\n  "genes": [\n    { "id": "b2943", "name": "galP" },\n    { "id": "b2388", "name": "glk" }\n  ]\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "kappa",
    name: "Kappa",
    tier: "pre-alpha",
    ext: "ka",
    extensions: [".ka"],
    family: "plaintext",
    defaultCode:
      "// Reversible ligand-receptor binding and phosphorylation\n%agent: L(r)\n%agent: R(l, Y{u p})\n\n%var: 'k_on' 0.01\n%var: 'k_off' 0.1\n%var: 'k_phos' 0.5\n\n%init: 100 L(r[.])\n%init: 50 R(l[.], Y{u})\n\n%obs: 'BoundComplex' |L(r[1]), R(l[1])|\n%obs: 'PhosphoR' |R(Y{p})|\n\n'bind' L(r[.]), R(l[.]) <-> L(r[1]), R(l[1]) @ k_on, k_off\n'phosphorylate' L(r[1]), R(l[1], Y{u}) -> L(r[1]), R(l[1], Y{p}) @ k_phos",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "autoprotocol",
    name: "Autoprotocol",
    tier: "pre-alpha",
    ext: "autoprotocol.json",
    extensions: [".ap.json", ".autoprotocol.json"],
    family: "json",
    defaultCode:
      '{\n  "refs": {\n    "master_mix": { "new": "micro-1.5", "discard": true, "store": { "where": "cold_4" } },\n    "pcr_plate": { "new": "96-pcr", "store": { "where": "ambient" } }\n  },\n  "instructions": [\n    {\n      "op": "dispense",\n      "object": "pcr_plate",\n      "reagent": "water",\n      "columns": [{ "column": 0, "volume": "20:microliter" }]\n    },\n    {\n      "op": "pipette",\n      "groups": [{ "transfer": [{ "from": "master_mix/0", "to": "pcr_plate/A1", "volume": "10:microliter" }] }]\n    },\n    { "op": "spin", "object": "pcr_plate", "acceleration": "1500:g", "duration": "1:minute" },\n    {\n      "op": "thermocycle",\n      "object": "pcr_plate",\n      "lid_temperature": "105:celsius",\n      "groups": [{ "cycles": 30, "steps": [{ "temperature": "95:celsius", "duration": "30:second" }] }]\n    }\n  ]\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "allotrope",
    name: "Allotrope ASM",
    tier: "pre-alpha",
    ext: "asm.json",
    extensions: [".asm.json", ".allotrope.json"],
    family: "json",
    defaultCode:
      '{\n  "$asm.manifest": "http://purl.allotrope.org/manifests/chromatography/BENCHLING/2023/09/chromatography.manifest",\n  "liquid chromatography aggregate document": {\n    "measurement aggregate document": {\n      "measurement document": [\n        {\n          "measurement identifier": "LC_RUN_01",\n          "sample document": { "sample identifier": "MAB_BATCH_42" },\n          "wavelength": { "value": 280, "unit": "nm" },\n          "flow rate": { "value": 1.0, "unit": "mL/min" },\n          "peak list": {\n            "peak": [\n              {\n                "peak identifier": "PK_MONOMER",\n                "written name": "IgG1 Monomer",\n                "peak retention time": { "value": 6.42, "unit": "min" },\n                "peak area": { "value": 1450.5, "unit": "mAU*s" },\n                "peak height": { "value": 120.4, "unit": "mAU" }\n              }\n            ]\n          }\n        }\n      ]\n    }\n  }\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "physicell",
    name: "PhysiCell / MultiCellDS",
    tier: "pre-alpha",
    ext: "physicell.xml",
    extensions: [".physicell.xml", ".multicellds.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<PhysiCell_settings version="devel-version">\n  <domain>\n    <x_min>-500</x_min><x_max>500</x_max><y_min>-500</y_min><y_max>500</y_max>\n    <z_min>-10</z_min><z_max>10</z_max><dx>20</dx><dy>20</dy><dz>20</dz><use_2D>true</use_2D>\n  </domain>\n  <overall>\n    <max_time units="min">7200</max_time>\n    <dt_diffusion units="min">0.01</dt_diffusion><dt_mechanics units="min">0.1</dt_mechanics><dt_phenotype units="min">6</dt_phenotype>\n  </overall>\n  <microenvironment_setup>\n    <variable name="oxygen" units="mmHg" ID="0">\n      <physical_parameter_set>\n        <diffusion_coefficient units="micron^2/min">100000.0</diffusion_coefficient>\n        <decay_rate units="1/min">0.1</decay_rate>\n      </physical_parameter_set>\n      <initial_condition units="mmHg">38.0</initial_condition>\n      <Dirichlet_boundary_condition units="mmHg" enabled="true">38.0</Dirichlet_boundary_condition>\n    </variable>\n  </microenvironment_setup>\n  <cell_definitions>\n    <cell_definition name="tumor_cell" ID="0">\n      <initial_population>250</initial_population>\n      <phenotype>\n        <cycle code="5" name="live"><phase_transition_rates units="1/min"><rate start_index="0" end_index="0">0.00072</rate></phase_transition_rates></cycle>\n        <death><model code="100" name="apoptosis"><death_rate units="1/min">5.31667e-05</death_rate></model></death>\n      </phenotype>\n    </cell_definition>\n  </cell_definitions>\n</PhysiCell_settings>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ada",
    name: "Ada 83/2012",
    tier: "pre-alpha",
    ext: "adb",
    extensions: [".adb", ".ads", ".ada"],
    family: "plaintext",
    defaultCode:
      "-- Ada 95 Avionics Attitude Filter\npackage body IMU_Filter is\n  Alpha : constant Float := 0.98;\n  Dt    : constant Float := 0.01;\n  Pitch : Float := 0.0;\n  procedure Update (Gyro_Rate : in Float; Accel_Angle : in Float) is\n  begin\n    Pitch := Alpha * (Pitch + Gyro_Rate * Dt) + (1.0 - Alpha) * Accel_Angle;\n  end Update;\nend IMU_Filter;\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "algol60",
    name: "ALGOL 60",
    tier: "pre-alpha",
    ext: "alg",
    extensions: [".alg", ".a60", ".algol"],
    family: "plaintext",
    defaultCode:
      "begin\n  comment ALGOL 60 Euler Stepper;\n  real y, dy, dt, t;\n  integer n, i;\n  y := 1.0;\n  dt := 0.05;\n  n := 20;\n  for i := 1 step 1 until n do\n  begin\n    dy := -0.5 * y;\n    y := y + dt * dy;\n  end;\nend\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "apl",
    name: "APL",
    tier: "pre-alpha",
    ext: "apl",
    extensions: [".apl", ".aplf", ".dyalog"],
    family: "plaintext",
    defaultCode:
      "\u235d APL Vector Statistics\nX \u2190 2.5 4.0 3.5 6.0 4.0\nN \u2190 \u2374X\nMEAN \u2190 (+/X) \u00f7 N\nVAR \u2190 (+/(X - MEAN) \u22c6 2) \u00f7 N\nSTD \u2190 VAR \u22c6 0.5\n\u2395 \u2190 MEAN\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ascend",
    name: "ASCEND",
    tier: "pre-alpha",
    ext: "a4c",
    extensions: [".a4c", ".a4l", ".asc"],
    family: "plaintext",
    defaultCode:
      "(* ASCEND Isothermal Flash Balance *)\nMODEL flash_drum;\n  F, V, L IS_A molar_rate;\n  z, y, x, K IS_A factor;\n  F = V + L;\n  F * z = V * y + L * x;\n  y = K * x;\nMETHODS\n  METHOD specify;\n    FIX F;\n    FIX z;\n    FIX K;\n  END specify;\nEND flash_drum;\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "avl",
    name: "MIT AVL",
    tier: "pre-alpha",
    ext: "avl",
    extensions: [".avl", ".mass", ".run", ".airfoil"],
    family: "plaintext",
    defaultCode:
      "Rectangular Wing\n0.15\n0 0 0.0\n12.0 1.5 8.0\n0.375 0.0 0.0\nSURFACE\nMain Wing\n8 1.0 12 -2.0\nYDUPLICATE\n0.0\nSECTION\n0.0 0.0 0.0 1.5 0.0\nNACA\n2412\nSECTION\n0.0 4.0 0.0 1.5 0.0\nNACA\n2412\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "blif",
    name: "Berkeley BLIF",
    tier: "pre-alpha",
    ext: "blif",
    extensions: [".blif", ".mv"],
    family: "plaintext",
    defaultCode:
      "# Berkeley BLIF 1-bit Full Adder\n.model full_adder\n.inputs a b cin\n.outputs sum cout\n.names a b cin sum\n100 1\n010 1\n001 1\n111 1\n.names a b cin cout\n11- 1\n1-1 1\n-11 1\n.end\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "bondgraph",
    name: "Bond Graph",
    tier: "pre-alpha",
    ext: "bg",
    extensions: [".bg", ".enp", ".enport"],
    family: "plaintext",
    defaultCode:
      "# Series RLC Circuit Bond Graph (1-junction)\nSYSTEM SeriesRLC\nSE Vin = 10.0\nR R1 = 2.0\nI L1 = 0.05\nC C1 = 0.001\nJUNCTION 1 J1\nBOND Vin -> J1\nBOND J1 -> R1\nBOND J1 -> L1\nBOND J1 -> C1\nEND\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "csound",
    name: "Csound",
    tier: "pre-alpha",
    ext: "csd",
    extensions: [".csd", ".orc", ".sco"],
    family: "plaintext",
    defaultCode:
      "; Csound Unit-Generator Orchestra\nsr = 44100\nkr = 4410\nksmps = 10\nnchnls = 1\n\ninstr 1\n  iamp = p4\n  icps = p5\n  aenv linen iamp, 0.05, p3, 0.1\n  asig oscil aenv, icps, 1\n  out asig\nendin\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "excellon",
    name: "Excellon NC Drill",
    tier: "pre-alpha",
    ext: "drl",
    extensions: [".drl", ".xln", ".exc"],
    family: "plaintext",
    defaultCode: `; Excellon NC Drill - Controller Carrier PCB
M48
INCH,TZ
FMAT,2
T01C0.020
T02C0.039
T03C0.063
T04C0.126
%
G90
G05
; T01 Signal & Ground Via Stitching Array
T01
X06000Y06000
X09000Y06000
X12000Y06000
X15000Y06000
X15000Y09000
X12000Y09000
X09000Y09000
X06000Y09000
; T02 Dual-Row 2x6 Pin Header
T02
X10000Y14000
X11000Y14000
X12000Y14000
X13000Y14000
X14000Y14000
X15000Y14000
X15000Y15000
X14000Y15000
X13000Y15000
X12000Y15000
X11000Y15000
X10000Y15000
; T03 Stitched Connector Slot & Power Lugs
T03
X21000Y08000
X21600Y08000
X22200Y08000
X22800Y08000
X21000Y14000
X22800Y14000
; T04 M3 Corner Mounting Holes
T04
X03000Y03000
X25000Y03000
X25000Y18000
X03000Y18000
M30
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "fasta",
    name: "FASTA",
    tier: "pre-alpha",
    ext: "fasta",
    extensions: [".fasta", ".fa", ".fna", ".faa", ".fastq"],
    family: "plaintext",
    defaultCode:
      ">NC_000913_lacZ E. coli beta-galactosidase fragment\nATGACCATGATTACGGATTCACTGGCCGTCGTTTTACAACGTCGTGACTGGGAAAACCCT\nGGCGTTACCCAACTTAATCGCCTTGCAGCACATCCCCCTTTCGCCAGCTGGCGTAATAGC\nGAAGAGGCCCGCACCGATCGCCCTTCCCAACAGTTGCGCAGCCTGAATGGCGAATGGCGC\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "forth",
    name: "ANS Forth",
    tier: "pre-alpha",
    ext: "fth",
    extensions: [".fth", ".4th", ".forth", ".fs"],
    family: "plaintext",
    defaultCode:
      "\\ Forth Telescope Azimuth Slewing\n1000 CONSTANT MAX-RATE\n25 CONSTANT GAIN\nVARIABLE TARGET-AZ\nVARIABLE CURR-AZ\n: ERR-AZ ( -- n ) TARGET-AZ @ CURR-AZ @ - ;\n: SLEW-STEP ( -- ) ERR-AZ GAIN * MAX-RATE MIN CURR-AZ +! ;\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gamess",
    name: "GAMESS-US",
    tier: "pre-alpha",
    ext: "gms",
    extensions: [".gms", ".mop", ".zmat", ".inp"],
    family: "plaintext",
    defaultCode:
      "! GAMESS Water RHF Input\n $CONTRL SCFTYP=RHF RUNTYP=ENERGY ICHARG=0 MULT=1 $END\n $SYSTEM TIMLIM=10 MEMORY=1000000 $END\n $BASIS GBASIS=N31 NGAUSS=6 NDFUNC=1 $END\n $DATA\nWater molecule\nCNV 2\n\nO  8.0  0.00000  0.00000  0.11730\nH  1.0  0.00000  0.75720 -0.46920\n $END\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gasp4",
    name: "GASP IV",
    tier: "pre-alpha",
    ext: "g4",
    extensions: [".g4", ".gasp"],
    family: "plaintext",
    defaultCode:
      "C GASP IV COMBINED CONTINUOUS/DISCRETE MODEL\n      SUBROUTINE STATE\n      PARAM TA = 1800.0, KHEAT = 0.08\n      SS(1) = 400.0\n      DD(1) = KHEAT * (TA - SS(1))\n      RETURN\n      END\n      SUBROUTINE SCOND\n      IF (SS(1) .GE. 1650.0) CALL EVNTS(1)\n      RETURN\n      END\n      FIN\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "hpgl",
    name: "HP-GL / HP-GL/2",
    tier: "pre-alpha",
    ext: "hpgl",
    extensions: [".hpgl", ".plt", ".hpg"],
    family: "plaintext",
    defaultCode: `IN;PA;SP1;
PU200,200;
PD3800,200,4000,400,4000,2600,3800,2800,200,2800,0,2600,0,400,200,200;
SP2;
PU1200,1500;
PD2000,2300,2800,1500,2000,700,1200,1500;
PU1500,1500;
PD2000,2000,2500,1500,2000,1000,1500,1500;
PU450,550;PD900,550,900,2450,450,2450,450,550;
PU3100,550;PD3550,550,3550,2450,3100,2450,3100,550;
SP3;
PU1750,1300;PD1750,1700,1900,1500,2050,1700,2050,1300;
PU2150,1300;PD2350,1300,2350,1500,2150,1500,2150,1700,2350,1700;
PU0,0;SP0;PG;
`,
    supportsDiagram: false,
    supportsSimulation: true,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "idl",
    name: "OMG IDL / Interactive Data",
    tier: "pre-alpha",
    ext: "idl",
    extensions: [".idl", ".pro"],
    family: "plaintext",
    defaultCode:
      "; IDL Planck Blackbody Curve\nPRO planck_spectrum, temp, lambda_um, rad\n  h = 6.626e-34\n  c = 2.998e8\n  k = 1.381e-23\n  wl = lambda_um * 1.0e-6\n  rad = (2.0 * h * c^2) / (wl^5 * (EXP((h * c) / (wl * k * temp)) - 1.0))\nEND\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lef-def",
    name: "LEF / DEF-compat",
    tier: "pre-alpha",
    ext: "lef",
    extensions: [".lef", ".def"],
    family: "plaintext",
    defaultCode:
      "# Cadence LEF Standard Cell\nVERSION 5.8 ;\nUNITS\n  DATABASE MICRONS 1000 ;\nEND UNITS\nLAYER metal1\n  TYPE ROUTING ;\n  WIDTH 0.14 ;\n  PITCH 0.28 ;\nEND metal1\nMACRO INVX1\n  CLASS CORE ;\n  SIZE 0.56 BY 2.80 ;\n  PIN A\n    DIRECTION INPUT ;\n  END A\n  PIN Y\n    DIRECTION OUTPUT ;\n  END Y\nEND INVX1\nEND LIBRARY\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lisp",
    name: "Common Lisp",
    tier: "pre-alpha",
    ext: "lisp",
    extensions: [".lisp", ".lsp", ".mac", ".max"],
    family: "plaintext",
    defaultCode:
      "; LISP 1.5 Horner Polynomial Evaluation\n(SETQ A0 1.5)\n(SETQ A1 -2.0)\n(SETQ A2 0.75)\n(DEFUN EVAL-POLY (X)\n  (+ A0 (* X (+ A1 (* X A2)))))\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "matlab",
    name: "MATLAB / Octave-compat",
    tier: "pre-alpha",
    ext: "m",
    extensions: [".m"],
    family: "plaintext",
    defaultCode:
      "% Classic MATLAB Lorenz ODE Right-Hand Side\nfunction dxdt = lorenz_rhs(t, x)\n  sigma = 10.0;\n  rho = 28.0;\n  beta = 2.6667;\n  dx = sigma * (x2 - x1);\n  dy = x1 * (rho - x3) - x2;\n  dz = x1 * x2 - beta * x3;\n  dxdt = [dx; dy; dz];\nend\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mimic",
    name: "MIMIC",
    tier: "pre-alpha",
    ext: "mim",
    extensions: [".mim", ".mimic", ".midas"],
    family: "plaintext",
    defaultCode:
      "* MIMIC VAN DER POL OSCILLATOR\n  CON(MU, 1.5)\n  PAR(X0, 2.0, Y0, 0.0)\n  DX    X     Y\n  DY1   MPY   X, X\n  DY2   SUB   1.0, DY1\n  DY3   MPY   MU, DY2\n  DY4   MPY   DY3, Y\n  DY    SUB   DY4, X\n  X     INT   DX, X0\n  Y     INT   DY, Y0\n  FIN(T, 20.0)\n  OUT(T, X, Y)\n  END\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "omola",
    name: "Omola",
    tier: "pre-alpha",
    ext: "omo",
    extensions: [".omo", ".om", ".omola"],
    family: "plaintext",
    defaultCode:
      "% OMOLA First-Order Thermal Tank\nThermalTank ISA Model;\n  PARAMETER C = 4200.0;\n  PARAMETER G = 12.0;\n  PARAMETER Tamb = 293.15;\n  VARIABLE T, Qin;\n  EQUATION\n    C * T' = Qin - G * (T - Tamb);\n    Qin = 1500.0;\nEND ThermalTank;\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "origen",
    name: "ORNL ORIGEN",
    tier: "pre-alpha",
    ext: "ori",
    extensions: [".ori", ".origen", ".o2"],
    family: "plaintext",
    defaultCode:
      "TIT  U-235 PWR Burnup and 10-Year Decay\nBAS  1.0 Metric Ton Initial Heavy Metal\nLIB  0 1 2 3 204 205 206 0 1 0\nINP  1 1 0 0 1 1\n922350 35000.0\n922380 965000.0\nIRP  300.0 37.5 1 2 4 2\nDEC  3650.0 2 3 4 2\nOUT  3 1 0 0\nEND\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "palasm",
    name: "PALASM",
    tier: "pre-alpha",
    ext: "pds",
    extensions: [".pds", ".pal", ".abl", ".pld", ".cupl"],
    family: "plaintext",
    defaultCode:
      "; PALASM2 Address Decoder for PAL16L8\nCHIP DECODER PAL16L8\nPIN 1 A15\nPIN 2 A14\nPIN 3 A13\nPIN 19 /CS_RAM\nPIN 18 /CS_ROM\nEQUATIONS\n/CS_RAM = A15 * /A14\n/CS_ROM = /A15 * /A14 * /A13\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "pds3",
    name: "NASA PDS3",
    tier: "pre-alpha",
    ext: "lbl",
    extensions: [".lbl", ".pds", ".odl"],
    family: "ini",
    defaultCode:
      "PDS_VERSION_ID = PDS3\nRECORD_TYPE = FIXED_LENGTH\nRECORD_BYTES = 1204\nTARGET_NAME = MARS\nSPACECRAFT_NAME = VIKING_ORBITER_1\nSLANT_DISTANCE = 1850.5 <KM>\nEXPOSURE_DURATION = 0.045 <S>\nOBJECT = IMAGE\n  LINES = 1056\n  LINE_SAMPLES = 1204\n  SAMPLE_BITS = 8\nEND_OBJECT = IMAGE\nEND\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "plankalkul",
    name: "Plankalk\u00fcl",
    tier: "pre-alpha",
    ext: "pk",
    extensions: [".pk", ".plk", ".plankalkul"],
    family: "plaintext",
    defaultCode:
      "# Konrad Zuse Plankalkul (linearized)\nP1 max2(V0[:S1.16], V1[:S1.16]) => R0[:S1.16]\n  W\n  (V0 > V1) -> V0 => R0\n  (V0 <= V1) -> V1 => R0\nFin\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "sap",
    name: "SAP IV / SAP2000-compat",
    tier: "pre-alpha",
    ext: "sap",
    extensions: [".sap", ".s2k", ".sap4"],
    family: "plaintext",
    defaultCode:
      '$ SAP2000 Text Input Model\nTABLE:  "PROGRAM CONTROL"\n   ProgramName=SAP2000   CurrUnits="KN, m, C"\n\nTABLE:  "JOINT COORDINATES"\n   Joint=1   XorR=0   Y=0   Z=0\n   Joint=2   XorR=5   Y=0   Z=0\n\nTABLE:  "CONNECTIVITY - FRAME"\n   Frame=1   JointI=1   JointJ=2\n\nTABLE:  "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"\n   Material=STEEL   E1=2.0E8   U12=0.3\nEND TABLE DATA\n',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "scpi",
    name: "SCPI (IEEE 488.2)",
    tier: "pre-alpha",
    ext: "scpi",
    extensions: [".scpi", ".gpib"],
    family: "plaintext",
    defaultCode:
      "# SCPI Automated Bench Test\n*RST\n*CLS\n:SOURce:VOLTage 5.0\n:SOURce:CURRent:LIMit 0.5\n:CONFigure:VOLTage:DC 10, 0.001\n:TRIGger:SOURce IMMediate\n:MEASure:VOLTage:DC?\n*OPC?\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "sdf",
    name: "Standard Delay Format (SDF)",
    tier: "pre-alpha",
    ext: "sdf",
    extensions: [".sdf", ".sdf3"],
    family: "plaintext",
    defaultCode:
      '(DELAYFILE\n  (SDFVERSION "3.0")\n  (DESIGN "alu_core")\n  (TIMESCALE 1ns)\n  (CELL\n    (CELLTYPE "NAND2X1")\n    (INSTANCE u_nand0)\n    (DELAY\n      (ABSOLUTE\n        (IOPATH A Y (0.12:0.15:0.19) (0.11:0.14:0.18))\n        (IOPATH B Y (0.13:0.16:0.20) (0.12:0.15:0.19))\n      )\n    )\n  )\n)\n',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "code",
  },
  {
    id: "simula67",
    name: "Simula 67",
    tier: "pre-alpha",
    ext: "sim",
    extensions: [".sim", ".sim67"],
    family: "plaintext",
    defaultCode:
      "SIMULATION BEGIN\n  COMMENT M/M/1 Discrete-Event Queue in SIMULA 67;\n  REAL arrival_rate, service_rate, util;\n  INTEGER queue_len;\n  arrival_rate := 0.8;\n  service_rate := 1.0;\n  util := arrival_rate / service_rate;\n  PROCESS CLASS Customer;\n  BEGIN\n    HOLD(1.25);\n  END;\n  ACTIVATE NEW Customer AT 0.0;\n  HOLD(100.0);\nEND;\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "spice-kernels",
    name: "NAIF SPICE Kernels",
    tier: "pre-alpha",
    ext: "tf",
    extensions: [".tf", ".tpc", ".tls", ".tm", ".ti", ".tsc"],
    family: "plaintext",
    defaultCode:
      "KPL/PCK\nEarth Planetary Constants Kernel\n\\begindata\nBODY399_GM = ( 398600.435436 )\nBODY399_RADII = ( 6378.1366 6378.1366 6356.7519 )\nBODY399_J2 = ( 1.0826269e-3 )\n\\begintext\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "strudl",
    name: "ICES STRUDL",
    tier: "pre-alpha",
    ext: "strudl",
    extensions: [".strudl", ".gti"],
    family: "plaintext",
    defaultCode:
      "STRUDL 'PORTAL' '2D STEEL PORTAL FRAME'\nUNITS KIPS FEET\nTYPE PLANE FRAME\nJOINT COORDINATES\n  1 0.0 0.0 SUPPORT\n  2 0.0 12.0\n  3 20.0 12.0\n  4 20.0 0.0 SUPPORT\nMEMBER INCIDENCES\n  1 1 2\n  2 2 3\n  3 3 4\nCONSTANTS\n  E 29000.0 ALL\nLOADING 1 'WIND LOAD'\n  JOINT LOADS\n    2 FORCE X 10.0\nSTIFFNESS ANALYSIS\nLIST DISPLACEMENTS FORCES\nFINISH\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "tle",
    name: "NORAD TLE / 3LE",
    tier: "pre-alpha",
    ext: "tle",
    extensions: [".tle", ".3le"],
    family: "plaintext",
    defaultCode:
      "ISS (ZARYA)\n1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9009\n2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "vtk",
    name: "VTK Legacy",
    tier: "pre-alpha",
    ext: "vtk",
    extensions: [".vtk"],
    family: "plaintext",
    defaultCode:
      "# vtk DataFile Version 3.0\n2D Quad Plate Mesh\nASCII\nDATASET POLYDATA\nPOINTS 4 float\n0.0 0.0 0.0\n1.0 0.0 0.0\n1.0 1.0 0.0\n0.0 1.0 0.0\nPOLYGONS 1 5\n4 0 1 2 3\nPOINT_DATA 4\nSCALARS temperature float 1\nLOOKUP_TABLE default\n300.0 310.0 320.0 305.0\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "zemax",
    name: "Zemax ZMX-compat",
    tier: "pre-alpha",
    ext: "zmx",
    extensions: [".zmx", ".len", ".seq"],
    family: "plaintext",
    defaultCode:
      "! Zemax Lens Prescription\nVERS 190513\nNAME Biconvex Singlet f=100mm\nUNIT MM X W UM\nENPD 25.0\nWAVM 1 0.58756 1.0\nSURF 0\n  TYPE STANDARD\n  CURV 0.0\n  DISZ INFINITY\nSURF 1\n  TYPE STANDARD\n  CURV 0.01\n  DISZ 6.0\n  GLAS N-BK7\n  DIAM 15.0\nSURF 2\n  TYPE STANDARD\n  CURV -0.01\n  DISZ 98.0\n  DIAM 15.0\nSURF 3\n  TYPE STANDARD\n  CURV 0.0\n  DISZ 0.0\n",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "citygml",
    name: "OGC CityGML",
    tier: "pre-alpha",
    ext: "citygml",
    extensions: [".citygml", ".gml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<CityModel xmlns="http://www.opengis.net/citygml/2.0"\n           xmlns:core="http://www.opengis.net/citygml/2.0"\n           xmlns:bldg="http://www.opengis.net/citygml/building/2.0"\n           xmlns:gml="http://www.opengis.net/gml">\n  <gml:name>Historic Rotunda HBIM Precinct</gml:name>\n  <cityObjectMember>\n    <bldg:Building gml:id="BLDG_ROTUNDA_01">\n      <gml:name>Classical Rotunda</gml:name>\n      <bldg:yearOfConstruction>125</bldg:yearOfConstruction>\n      <bldg:measuredHeight uom="m">43.3</bldg:measuredHeight>\n      <bldg:lod2Solid>\n        <gml:Solid>\n          <gml:exterior>\n            <gml:CompositeSurface>\n              <gml:surfaceMember>\n                <gml:Polygon gml:id="POLY_FLOOR">\n                  <gml:exterior>\n                    <gml:LinearRing>\n                      <gml:posList srsDimension="3">\n                        0 0 0 20 0 0 20 20 0 0 20 0 0 0 0\n                      </gml:posList>\n                    </gml:LinearRing>\n                  </gml:exterior>\n                </gml:Polygon>\n              </gml:surfaceMember>\n              <gml:surfaceMember>\n                <gml:Polygon gml:id="POLY_DRUM_NORTH">\n                  <gml:exterior>\n                    <gml:LinearRing>\n                      <gml:posList srsDimension="3">\n                        0 20 0 20 20 0 20 20 43.3 0 20 43.3 0 20 0\n                      </gml:posList>\n                    </gml:LinearRing>\n                  </gml:exterior>\n                </gml:Polygon>\n              </gml:surfaceMember>\n              <gml:surfaceMember>\n                <gml:Polygon gml:id="POLY_DOME_CAP">\n                  <gml:exterior>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: true,
    defaultView: "3d",
  },
  {
    id: "abc",
    name: "ABC Notation",
    tier: "pre-alpha",
    ext: "abc",
    extensions: [".abc"],
    family: "plaintext",
    defaultCode:
      "% Sample ABC tune with pickup bar and chord\nX:1\nT:Cooley's Reel\nM:4/4\nL:1/8\nQ:1/4=120\nK:Edor\n|:D2|EB{c}BA B2 EB|~B2 AB dBAG|FDAD BDAD|FDAD dAFD|\nEBBA B2 EB|B2 AB defg|afec dBAF|[EG]2 F2 E4:|",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "humdrum",
    name: "Humdrum **kern",
    tier: "pre-alpha",
    ext: "krn",
    extensions: [".krn"],
    family: "plaintext",
    defaultCode:
      "!! COM: Bach, Johann Sebastian\n!! OTL: Chorale Fragment in C Major\n**kern\t**kern\n*clefF4\t*clefG2\n*k[]\t*k[]\n*M4/4\t*M4/4\n=1\t=1\n4C\t4e\n4D\t4f#\n4E\t4g\n4F\t4a\n=2\t=2\n2G\t2b\n2C\t2cc\n==\t==\n*-\t*-",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lilypond",
    name: "GNU LilyPond",
    tier: "pre-alpha",
    ext: "ly",
    extensions: [".ly"],
    family: "plaintext",
    defaultCode:
      '\\version "2.24.0"\n\n\\header {\n  title = "Chorale Fragment"\n  composer = "J. S. Bach"\n  tagline = ##f\n}\n\n\\score {\n  \\new Staff {\n    \\clef treble\n    \\key g \\major\n    \\time 4/4\n    \\relative c\' {\n      d4 g8 a b4 c |\n      d2 g,4 r |\n      <b d g>2 fis\'\'8. e16 d4 |\n    }\n  }\n  \\layout { }\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "musicxml",
    name: "MusicXML",
    tier: "pre-alpha",
    ext: "musicxml",
    extensions: [".musicxml", ".mxl.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0">\n  <part-list>\n    <score-part id="P1">\n      <part-name>Melody</part-name>\n    </score-part>\n  </part-list>\n  <part id="P1">\n    <measure number="1">\n      <attributes>\n        <divisions>2</divisions>\n        <time>\n          <beats>4</beats>\n          <beat-type>4</beat-type>\n        </time>\n        <clef>\n          <sign>G</sign>\n          <line>2</line>\n        </clef>\n      </attributes>\n      <note>\n        <pitch>\n          <step>C</step>\n          <octave>4</octave>\n        </pitch>\n        <duration>2</duration>\n      </note>\n      <note>\n        <pitch>\n          <step>E</step>\n          <octave>4</octave>\n        </pitch>\n        <duration>2</duration>\n      </note>\n      <note>\n        <chord/>\n        <pitch>\n          <step>G</step>\n          <octave>4</octave>\n        </pitch>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "annisql",
    name: "ANNIS Query Language",
    tier: "pre-alpha",
    ext: "aql",
    extensions: [".aql", ".annis"],
    family: "plaintext",
    defaultCode:
      '// Multilevel ANNIS Query Language example: NP dominating a noun token aligned with a lemma\ncat="NP" & tok="fox", pos=/NN.*/ & pos="DET" & #1 > #2 & #3 . #2 & #1 _i_ #2',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cqp",
    name: "CQP Corpus Query",
    tier: "pre-alpha",
    ext: "cqp",
    extensions: [".cqp"],
    family: "plaintext",
    defaultCode:
      '# Simple noun phrase concordance query in CQP\ndet:[pos="DET"]? adj:[pos="ADJ"]{0,3} head:[pos="NOUN|PROPN" & !word="thing"] within s;',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cldf",
    name: "CLDF",
    tier: "pre-alpha",
    ext: "cldf.json",
    extensions: [".cldf.json"],
    family: "json",
    defaultCode:
      '{\n  "@context": [\n    "http://www.w3.org/ns/csvw",\n    {\n      "@language": "en"\n    }\n  ],\n  "dc:conformsTo": "http://cldf.clld.org/v1.0/terms.rdf#Wordlist",\n  "dc:title": "Polynesian Basic Vocabulary Sample",\n  "tables": [\n    {\n      "url": "forms.csv",\n      "dc:conformsTo": "http://cldf.clld.org/v1.0/terms.rdf#FormTable",\n      "tableSchema": {\n        "columns": [\n          {\n            "name": "ID",\n            "datatype": "string",\n            "propertyUrl": "http://cldf.clld.org/v1.0/terms.rdf#id"\n          },\n          {\n            "name": "Language_ID",\n            "datatype": "string",\n            "propertyUrl": "http://cldf.clld.org/v1.0/terms.rdf#languageReference"\n          },\n          {\n            "name": "Parameter_ID",\n            "datatype": "string",\n            "propertyUrl": "http://cldf.clld.org/v1.0/terms.rdf#parameterReference"\n          },\n          {\n            "name": "Form",\n            "datatype": "string",\n            "propertyUrl": "http://cldf.clld.org/v1.0/terms.rdf#form"\n          }\n        ],\n        "primaryKey": ["ID"],\n        "foreignKeys": [\n          {\n            "columnReference": "Language_ID",',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "elan",
    name: "ELAN EAF",
    tier: "pre-alpha",
    ext: "eaf",
    extensions: [".eaf"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<ANNOTATION_DOCUMENT AUTHOR="Linguist" DATE="2026-01-15T10:30:00+00:00" FORMAT="3.0" VERSION="3.0">\n  <HEADER MEDIA_FILE="" TIME_UNITS="milliseconds">\n    <MEDIA_DESCRIPTOR MEDIA_URL="file:///corpus/dialogue01.wav" MIME_TYPE="audio/x-wav"/>\n    <PROPERTY NAME="lastUsedAnnotationId">a4</PROPERTY>\n  </HEADER>\n  <TIME_ORDER>\n    <TIME_SLOT TIME_SLOT_ID="ts1" TIME_VALUE="0"/>\n    <TIME_SLOT TIME_SLOT_ID="ts2" TIME_VALUE="1250"/>\n    <TIME_SLOT TIME_SLOT_ID="ts3" TIME_VALUE="1400"/>\n    <TIME_SLOT TIME_SLOT_ID="ts4" TIME_VALUE="2850"/>\n  </TIME_ORDER>\n  <TIER LINGUISTIC_TYPE_REF="utterance-lt" PARTICIPANT="Speaker A" TIER_ID="A_Utterance">\n    <ANNOTATION>\n      <ALIGNABLE_ANNOTATION ANNOTATION_ID="a1" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts2">\n        <ANNOTATION_VALUE>Kedu ka i mere?</ANNOTATION_VALUE>\n      </ALIGNABLE_ANNOTATION>\n    </ANNOTATION>\n    <ANNOTATION>\n      <ALIGNABLE_ANNOTATION ANNOTATION_ID="a2" TIME_SLOT_REF1="ts3" TIME_SLOT_REF2="ts4">\n        <ANNOTATION_VALUE>O di mma.</ANNOTATION_VALUE>\n      </ALIGNABLE_ANNOTATION>\n    </ANNOTATION>\n  </TIER>\n  <TIER LINGUISTIC_TYPE_REF="gloss-lt" PARENT_REF="A_Utterance" PARTICIPANT="Speaker A" TIER_ID="A_Gloss">\n    <ANNOTATION>\n      <REF_ANNOTATION ANNOTATION_ID="a3" ANNOTATION_REF="a1">\n        <ANNOTATION_VALUE>How are you doing?</ANNOTATION_VALUE>\n      </REF_ANNOTATION>\n    </ANNOTATION>\n    <ANNOTATION>\n      <REF_ANNOTATION ANNOTATION_ID="a4" ANNOTATION_REF="a2">\n        <ANNOTATION_VALUE>It is good.</ANNOTATION_VALUE>\n      </REF_ANNOTATION>\n    </ANNOTATION>\n  </TIER>\n  <LINGUISTIC_TYPE GRAPHIC_REFERENCES="false" LINGUISTIC_TYPE_ID="utterance-lt" TIME_ALIGNABLE="true"/>\n  <LINGUISTIC_TYPE CONSTRAINTS="Symbolic_Association" GRAPHIC_REFERENCES="false" LINGUISTIC_TYPE_ID="gloss-lt" TIME_ALIGNABLE="false"/>\n</ANNOTATION_DOCUMENT>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "textgrid",
    name: "Praat TextGrid",
    tier: "pre-alpha",
    ext: "textgrid",
    extensions: [".textgrid"],
    family: "plaintext",
    defaultCode:
      'File type = "ooTextFile"\nObject class = "TextGrid"\n\nxmin = 0\nxmax = 1.85\ntiers? <exists>\nsize = 2\nitem []:\n    item [1]:\n        class = "IntervalTier"\n        name = "words"\n        xmin = 0\n        xmax = 1.85\n        intervals: size = 3\n        intervals [1]:\n            xmin = 0\n            xmax = 0.65\n            text = "hello"\n        intervals [2]:\n            xmin = 0.65\n            xmax = 1.25\n            text = "phonetic"\n        intervals [3]:\n            xmin = 1.25\n            xmax = 1.85\n            text = "world"\n    item [2]:\n        class = "TextTier"\n        name = "events"\n        xmin = 0\n        xmax = 1.85\n        points: size = 2\n        points [1]:\n            number = 0.35\n            mark = "stress"\n        points [2]:\n            number = 1.40\n            mark = "release"',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ontolex",
    name: "OntoLex-Lemon",
    tier: "pre-alpha",
    ext: "ontolex",
    extensions: [".ontolex", ".lemon"],
    family: "owl2",
    defaultCode:
      '// Sample W3C OntoLex-Lemon / TEI Lex-0 computational lexicon\nprefix dbp: <http://dbpedia.org/resource/>;\nprefix lexinfo: <http://www.lexinfo.net/ontology/3.0/lexinfo#>;\n\nlexicon en_lex {\n  language: "en-US";\n}\n\nentry dog_n {\n  lexicon: en_lex;\n  pos: "noun";\n  canonical: "dog"@en-US;\n  form "dogs"@en-US;\n  sense dog_animal {\n    evokes: dbp:Dog;\n    definition: "A domesticated carnivorous mammal of the family Canidae.";\n    reference: <http://dbpedia.org/resource/Dog>;\n  }\n  sense dog_follow {\n    evokes: dbp:Pursuit;\n    definition: "To follow closely and persistently.";\n    reference: <http://example.org/concepts/Follow>;\n    relatedSense: dog_animal;\n  }\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lmnl",
    name: "LMNL",
    tier: "pre-alpha",
    ext: "lmnl",
    extensions: [".lmnl"],
    family: "plaintext",
    defaultCode:
      "[!-- Overlapping verse lines and syntactic sentences in LMNL --]\n[sonnet [author}William Shakespeare{author] [n}18{n]}\n[lg [n}1{n]}\n[l [n}1{n]}[s}Shall I compare thee to a summer's day?{l][lb]\n[l [n}2{n]}Thou art more lovely and more temperate:{s]{l]\n{lg]\n{sonnet]",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "tagml",
    name: "TAGML",
    tier: "pre-alpha",
    ext: "tagml",
    extensions: [".tagml"],
    family: "plaintext",
    defaultCode:
      '[! Overlapping syntactic and metrical layers in TAGML !]\n[text+doc @id="doc-1">\n[lg+verse type="sonnet">\n[l+verse n="1">[s+syntax>Shall I compare thee <l]\n[l+verse n="2">to a summer\'s day?<s]<l]\n[l+verse n="3">[q+speech speaker="poet">Thou art more lovely<l]\n[l+verse n="4">and more temperate.<q]<l]\n<lg]\n<text]',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "cts",
    name: "CITE / CTS Exchange",
    tier: "pre-alpha",
    ext: "cex",
    extensions: [".cex"],
    family: "plaintext",
    defaultCode:
      "#!cexversion\n3.0\n\n#!citelibrary\nname#Homer Iliad Venetus A Sample\nurn#urn:cite2:hmt:cex.v1:iliad_sample\nlicense#CC-BY-4.0\n\n#!ctscatalog\nurn#citationScheme#groupName#workTitle#versionLabel#exemplarLabel#online#lang\nurn:cts:greekLit:tlg0012.tlg001.msA:#book/line#Homer#Iliad#Venetus A##true#grc\n\n#!ctsdata\nurn:cts:greekLit:tlg0012.tlg001.msA:1.1#\u039c\u1fc6\u03bd\u03b9\u03bd \u1f04\u03b5\u03b9\u03b4\u03b5 \u03b8\u03b5\u1f70 \u03a0\u03b7\u03bb\u03b7\u03ca\u03ac\u03b4\u03b5\u03c9 \u1f08\u03c7\u03b9\u03bb\u1fc6\u03bf\u03c2\nurn:cts:greekLit:tlg0012.tlg001.msA:1.2#\u03bf\u1f50\u03bb\u03bf\u03bc\u03ad\u03bd\u03b7\u03bd, \u1f23 \u03bc\u03c5\u03c1\u03af' \u1f08\u03c7\u03b1\u03b9\u03bf\u1fd6\u03c2 \u1f04\u03bb\u03b3\u03b5' \u1f14\u03b8\u03b7\u03ba\u03b5,\nurn:cts:greekLit:tlg0012.tlg001.msA:1.3#\u03c0\u03bf\u03bb\u03bb\u1f70\u03c2 \u03b4' \u1f30\u03c6\u03b8\u03af\u03bc\u03bf\u03c5\u03c2 \u03c8\u03c5\u03c7\u1f70\u03c2 \u1f0c\u03ca\u03b4\u03b9 \u03c0\u03c1\u03bf\u0390\u03b1\u03c8\u03b5\u03bd",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "bibtex",
    name: "BibTeX / BibLaTeX",
    tier: "pre-alpha",
    ext: "bib",
    extensions: [".bib"],
    family: "plaintext",
    defaultCode:
      '% Sample BibTeX / BibLaTeX bibliography for textual scholarship\n\n@string{ cup = "Cambridge University Press" }\n@string{ jrs = "Journal of Roman Studies" }\n\n@preamble{ "\\newcommand{\\noopsort}[1]{}" }\n\n@comment{ Archive metadata for classical philology corpus }\n\n@article{west1973,\n  author = {West, Martin L.},\n  title = {Textual Criticism and Editorial Technique},\n  journal = jrs,\n  year = 1973,\n  volume = {63},\n  pages = {12--29},\n  month = jan # " 1973"\n}\n\n@book{reynolds1991,\n  author = {Reynolds, Leighton D. and Wilson, Nigel G.},\n  title = {Scribes and Scholars: A Guide to the Transmission of Greek and Latin Literature},\n  publisher = cup,\n  year = {1991},\n  edition = {3rd}\n}\n\n@inproceedings{elliott2017,\n  author = {Elliott, Tom and Bodard, Gabriel},\n  title = {EpiDoc: Epigraphic Documents in {TEI} {XML}},\n  booktitle = {Proceedings of Digital Classical Philology},\n  year = {2017},\n  pages = {45--64}\n}\n\n@manuscript{mediceus49,\n  title = {Codex Laurentianus Mediceus 39.1 (Vergilius)},\n  date = {0450~/0500~},\n  location = {Biblioteca Medicea Laurenziana, Florence}\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ris",
    name: "RIS Citations",
    tier: "pre-alpha",
    ext: "ris",
    extensions: [".ris"],
    family: "plaintext",
    defaultCode:
      "TY  - JOUR\nID  - lovelace-1843\nAU  - Menabrea, Luigi Federico\nAU  - Lovelace, Ada\nTI  - Sketch of the Analytical Engine Invented by Charles Babbage\nJO  - Scientific Memoirs\nVL  - 3\nSP  - 666\nEP  - 731\nPY  - 1843/08//\nDO  - 10.1000/analytical-engine-1843\nUR  - https://example.org/analytical-engine\nER  - \n\nTY  - BOOK\nID  - babbage-1864\nAU  - Babbage, Charles\nTI  - Passages from the Life of a Philosopher\nPB  - Longman, Green, Longman, Roberts, & Green\nCY  - London\nPY  - 1864\nSN  - 9780521170253\nER  -",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "mods",
    name: "LOC MODS XML",
    tier: "pre-alpha",
    ext: "mods",
    extensions: [".mods", ".mods.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<mods xmlns="http://www.loc.gov/mods/v3" version="3.8" ID="babbage-1864">\n  <titleInfo>\n    <title>Passages from the Life of a Philosopher</title>\n  </titleInfo>\n  <name type="personal">\n    <namePart type="family">Babbage</namePart>\n    <namePart type="given">Charles</namePart>\n    <role>\n      <roleTerm type="code" authority="marcrelator">aut</roleTerm>\n    </role>\n  </name>\n  <genre>book</genre>\n  <originInfo>\n    <place>\n      <placeTerm type="text">London</placeTerm>\n    </place>\n    <publisher>Longman, Green, Longman, Roberts, &amp; Green</publisher>\n    <dateIssued encoding="w3cdtf">1864</dateIssued>\n  </originInfo>\n  <identifier type="local">babbage-1864</identifier>\n</mods>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "eac-cpf",
    name: "EAC-CPF",
    tier: "pre-alpha",
    ext: "eac",
    extensions: [".eac", ".eac-cpf.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<eac-cpf xmlns="urn:isbn:1-931666-33-4">\n  <control>\n    <recordId>EAC-PERSON-1815-LOVELACE</recordId>\n    <maintenanceStatus>revised</maintenanceStatus>\n    <maintenanceAgency>\n      <agencyName>Science Museum Archive</agencyName>\n    </maintenanceAgency>\n  </control>\n  <cpfDescription>\n    <identity>\n      <entityType>person</entityType>\n      <nameEntry>\n        <part localType="surname">Lovelace</part>\n        <part localType="forename">Augusta Ada King, Countess of</part>\n      </nameEntry>\n    </identity>\n    <description>\n      <existDates>\n        <dateRange>\n          <fromDate standardDate="1815-12-10">10 December 1815</fromDate>\n          <toDate standardDate="1852-11-27">27 November 1852</toDate>\n        </dateRange>\n      </existDates>\n      <biogHist>\n        <p>English mathematician and writer chiefly known for her work on Charles Babbage\'s Analytical Engine.</p>\n      </biogHist>\n    </description>\n  </cpfDescription>\n</eac-cpf>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "ead3",
    name: "EAD3",
    tier: "pre-alpha",
    ext: "ead",
    extensions: [".ead", ".ead3.xml"],
    family: "xml",
    defaultCode:
      '<?xml version="1.0" encoding="UTF-8"?>\n<ead xmlns="http://ead3.archivists.org/schema/">\n  <control>\n    <recordid instanceurl="https://archives.example.org/records/MS-1958">MS-1958</recordid>\n    <filedesc>\n      <titlestmt>\n        <titleproper>Ada Lovelace Correspondence and Analytical Engine Notes</titleproper>\n      </titlestmt>\n    </filedesc>\n  </control>\n  <archdesc level="fonds">\n    <did>\n      <unittitle>Ada Lovelace Papers</unittitle>\n      <unitdate normal="1834/1852">1834-1852</unitdate>\n      <unitid>MS-1958</unitid>\n    </did>\n    <dsc>\n      <c level="series">\n        <did>\n          <unittitle>Series I: Mathematical Correspondence</unittitle>\n          <unitdate normal="1840/1844">1840-1844</unitdate>\n        </did>\n        <c level="file">\n          <did>\n            <unittitle>Letters to Charles Babbage</unittitle>\n            <unitdate normal="1843">1843</unitdate>\n          </did>\n          <c level="item">\n            <did>\n              <unittitle>Note G: Bernoulli Numbers Algorithm Draft</unittitle>\n              <unitdate normal="1843-07">July 1843</unitdate>\n            </did>\n          </c>\n        </c>\n      </c>\n    </dsc>\n  </archdesc>\n</ead>',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "edtf",
    name: "ISO 8601-2 EDTF",
    tier: "pre-alpha",
    ext: "edtf",
    extensions: [".edtf"],
    family: "plaintext",
    defaultCode:
      "# Historical & Manuscript Chronology Samples (ISO 8601-2 EDTF)\n-0490\n-0044-03-15\n1455?\n198X\n0450~/0500~\n1985-04-12/..\n../1760-12-03\n2001-21\n[1667,1668,1670..1672]\n{1960,1961-12}",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "fountain",
    name: "Fountain",
    tier: "pre-alpha",
    ext: "fountain",
    extensions: [".fountain"],
    family: "plaintext",
    defaultCode:
      "Title: The Observatory\nCredit: Written by\nAuthor: Ada Lovelace\nDraft date: 2026-01-15\n\n# Act I\n\nINT. OBSERVATORY DOME - NIGHT\n\nStars wheel slowly above the brass telescope.\n\nELENA\n(quietly)\nDid you calibrate the meridian circle?\n\nMARCUS\nJust finished. Look at the transit reading.\n\nELENA\nThat star shouldn't be there.\n\nCUT TO:\n\nEXT. COURTYARD - DAWN\n\nMARCUS\n(looking at his notebook)\nWe need to telegraph Greenwich before noon.\n\nFADE OUT.",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "gedcom",
    name: "GEDCOM 5.5/7.0",
    tier: "pre-alpha",
    ext: "ged",
    extensions: [".ged", ".gedcom"],
    family: "plaintext",
    defaultCode:
      "0 HEAD\n1 GEDC\n2 VERS 5.5.1\n2 FORM LINEAGE-LINKED\n1 CHAR UTF-8\n0 @I1@ INDI\n1 NAME Arthur /Pendelton/\n1 SEX M\n1 BIRT\n2 DATE 14 MAY 1920\n2 PLAC Manchester, England\n1 FAMS @F1@\n0 @I2@ INDI\n1 NAME Clara /Vance/\n1 SEX F\n1 BIRT\n2 DATE 22 SEP 1924\n2 PLAC Leeds, England\n1 FAMS @F1@\n0 @I3@ INDI\n1 NAME Eleanor /Pendelton/\n1 SEX F\n1 BIRT\n2 DATE 3 NOV 1951\n2 PLAC London, England\n1 FAMC @F1@\n0 @F1@ FAM\n1 HUSB @I1@\n1 WIFE @I2@\n1 CHIL @I3@\n1 MARR\n2 DATE 10 JUN 1948\n0 TRLR",
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "harris-matrix",
    name: "Harris Matrix",
    tier: "pre-alpha",
    ext: "hm",
    extensions: [".hm", ".harris"],
    family: "plaintext",
    defaultCode:
      'matrix Trench_A {\n  unit 101 {\n    type: deposit;\n    period: "Modern Topsoil";\n    edtf: "1900/1950";\n    above: 102, 104;\n  }\n\n  unit 102 {\n    type: fill;\n    period: "Late Medieval";\n    edtf: "1450";\n    above: 103;\n  }\n\n  unit 103 {\n    type: cut;\n    period: "Late Medieval";\n    edtf: "1420/1440";\n    cuts: 104;\n  }\n\n  unit 104 {\n    type: structure;\n    period: "Roman Imperial";\n    edtf: "0100/0250";\n    equal: 105;\n  }\n\n  unit 105 {\n    type: structure;\n    period: "Roman Imperial";\n    edtf: "0150/0220";\n  }\n}',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "iiif",
    name: "IIIF Presentation",
    tier: "pre-alpha",
    ext: "iiif.json",
    extensions: [".iiif.json", ".iiif"],
    family: "json",
    defaultCode:
      '{\n  "@context": "http://iiif.io/api/presentation/3/context.json",\n  "id": "https://example.org/iiif/manuscript-codex-1/manifest",\n  "type": "Manifest",\n  "label": {\n    "en": ["Codex Florentinus \u2014 Selected Folios"]\n  },\n  "items": [\n    {\n      "id": "https://example.org/iiif/manuscript-codex-1/canvas/f1r",\n      "type": "Canvas",\n      "label": {\n        "en": ["Folio 1r"]\n      },\n      "width": 1200,\n      "height": 1800,\n      "items": [\n        {\n          "id": "https://example.org/iiif/manuscript-codex-1/page/f1r/1",\n          "type": "AnnotationPage",\n          "items": [\n            {\n              "id": "https://example.org/iiif/manuscript-codex-1/annotation/f1r-image",\n              "type": "Annotation",\n              "motivation": "painting",\n              "body": {\n                "id": "https://example.org/images/f1r.jpg",\n                "type": "Image",\n                "format": "image/jpeg",\n                "width": 1200,\n                "height": 1800\n              },\n              "target": "https://example.org/iiif/manuscript-codex-1/canvas/f1r"\n            }\n          ]\n        }\n      ],\n      "annotations": [\n        {\n          "id": "https://example.org/iiif/manuscript-codex-1/annpage/f1r-zones",',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
  {
    id: "lpf",
    name: "Linked Places (LPF)",
    tier: "pre-alpha",
    ext: "lpf.json",
    extensions: [".lpf.json"],
    family: "json",
    defaultCode:
      '{\n  "@context": "https://linkedpasts.org/assets/linkedplaces-context-v1.1.jsonld",\n  "type": "FeatureCollection",\n  "features": [\n    {\n      "@id": "https://pleiades.stoa.org/places/520998",\n      "type": "Feature",\n      "properties": {\n        "title": "Constantinople",\n        "ccodes": ["TR"]\n      },\n      "names": [\n        { "toponym": "Byzantium", "when": { "timespans": [{ "start": { "in": "-0657" }, "end": { "in": "0330" } }] } },\n        {\n          "toponym": "Constantinople",\n          "when": { "timespans": [{ "start": { "in": "0330-05-11" }, "end": { "in": "1930" } }] }\n        }\n      ],\n      "geometry": {\n        "type": "Point",\n        "coordinates": [28.9784, 41.0082]\n      },\n      "when": {\n        "timespans": [\n          {\n            "start": { "in": "-0657" },\n            "end": { "in": "2026" }\n          }\n        ]\n      }\n    },\n    {\n      "@id": "https://pleiades.stoa.org/places/423025",\n      "type": "Feature",\n      "properties": {\n        "title": "Rome",\n        "ccodes": ["IT"]\n      },\n      "geometry": {\n        "type": "Point",',
    supportsDiagram: false,
    supportsSimulation: false,
    supports3d: false,
    defaultView: "inspector",
  },
];

const SIMULATION_CAPABLE_SLUGS = new Set([
  "acsl",
  "apdl",
  "asm",
  "atp",
  "cea",
  "cgmes",
  "chemkin",
  "cplex-lp",
  "csmp",
  "cyme",
  "datcom",
  "doe2",
  "dynamo",
  "edif",
  "esl",
  "esterel",
  "gams",
  "gaussian",
  "genbank",
  "gpss",
  "gridlabd",
  "gtfs",
  "hec-hms",
  "hec-ras",
  "hec1",
  "hec2",
  "ieee-cdf",
  "landgem",
  "lsdyna",
  "lustre",
  "matpower",
  "mcnp",
  "melcor",
  "mlxtran",
  "modflow",
  "molfile",
  "mps",
  "nec2",
  "nmodl",
  "ocpp",
  "oneliner",
  "openadr",
  "optical",
  "pdb",
  "powerfactory",
  "powerworld",
  "pslf",
  "pypsa",
  "rinex",
  "rtds",
  "sbol",
  "scale",
  "sdl",
  "sel",
  "simscript",
  "sinda",
  "slam",
  "smiles",
  "sparql",
  "tough",
  "trasys",
  "trnsys",
  "twentysim",
  "verilog",
  "vhdl",
]);

const CAD_3D_CAPABLE_SLUGS = new Set([
  "apt",
  "dxf",
  "gcode",
  "iges",
  "lsdyna",
  "molfile",
  "obj",
  "plot3d",
  "stl",
  "usgs-dem",
]);

const PREFER_CURATED_DEFAULTS = new Set<string>(["kicad", "atopile", "gerber", "gcode", "apt", "excellon", "hpgl"]);

export const ALL_EDITOR_LANGUAGES: readonly EditorLanguageInfo[] = BASE_EDITOR_LANGUAGES.map((lang) => {
  const gen = PREFER_CURATED_DEFAULTS.has(lang.id) ? undefined : GENERATED_LANGUAGE_DEFAULTS[lang.id];
  const supportsSimulation = lang.supportsSimulation || SIMULATION_CAPABLE_SLUGS.has(lang.id);
  const supports3d = lang.supports3d || CAD_3D_CAPABLE_SLUGS.has(lang.id);
  if (!gen && supportsSimulation === lang.supportsSimulation && supports3d === lang.supports3d) {
    return lang;
  }
  return {
    ...lang,
    supportsSimulation,
    supports3d,
    ...(gen
      ? {
          defaultCode: gen.defaultCode,
          ...(gen.defaultFiles ? { defaultFiles: gen.defaultFiles } : {}),
          ...(gen.defaultActiveFile ? { defaultActiveFile: gen.defaultActiveFile } : {}),
        }
      : {}),
  };
});

export const EDITOR_LANGUAGES: readonly EditorLanguageInfo[] = ALL_EDITOR_LANGUAGES.filter((lang) =>
  isLanguageFlagEnabled(lang.featureFlag ?? getLanguageFlagKey(lang.id), !lang.hiddenByDefault),
);

export function getVisibleEditorLanguages(isFlagEnabled?: (key: string) => boolean): readonly EditorLanguageInfo[] {
  return ALL_EDITOR_LANGUAGES.filter((lang) => {
    const flagKey = lang.featureFlag ?? getLanguageFlagKey(lang.id);
    if (isFlagEnabled) {
      if (lang.tier === "pre-alpha") {
        return isFlagEnabled(flagKey) || isFlagEnabled("editor_labs") || isLanguageFlagEnabled(flagKey, false);
      }
      return isLanguageEnabledInFlags(lang.id, isFlagEnabled);
    }
    return isLanguageFlagEnabled(flagKey, !lang.hiddenByDefault);
  });
}

export function useVisibleEditorLanguages(): readonly EditorLanguageInfo[] {
  const host = useEditorHost();
  const { isEnabled } = useFeatureFlags();
  const hasHostFlagPredicate = Boolean(host.isFeatureEnabled);
  return useMemo(
    () => getVisibleEditorLanguages(hasHostFlagPredicate ? isEnabled : undefined),
    [hasHostFlagPredicate, isEnabled],
  );
}

export const EDITOR_LANGUAGE_MAP: ReadonlyMap<string, EditorLanguageInfo> = new Map(
  ALL_EDITOR_LANGUAGES.flatMap((lang) => {
    const entries: [string, EditorLanguageInfo][] = [[lang.id, lang]];
    if (lang.id === "sysml2") {
      entries.push(["sysml", lang]);
    }
    return entries;
  }),
);

export function getLanguageInfo(idOrAlias?: string | null): EditorLanguageInfo {
  if (!idOrAlias) return EDITOR_LANGUAGES[0]!;
  const norm = idOrAlias.trim().toLowerCase();
  return EDITOR_LANGUAGE_MAP.get(norm) ?? EDITOR_LANGUAGES[0]!;
}

export function getLanguageExtension(idOrAlias?: string | null): string {
  return getLanguageInfo(idOrAlias).ext;
}

/**
 * Resolves the default view and split mode for a language from its per-language
 * configuration (`defaultView` / `defaultSplit`), falling back based on
 * capabilities (2D diagram -> 3D canvas -> simulation -> inspector) with split enabled.
 */
export function getDefaultLanguageView(langInfo: EditorLanguageInfo): {
  view: EditorDefaultView;
  isSplit: boolean;
} {
  const isViewSupported = (candidate: EditorDefaultView): boolean => {
    if (candidate === "diagram") return langInfo.supportsDiagram;
    if (candidate === "3d") return langInfo.supports3d;
    if (candidate === "simulation") return langInfo.supportsSimulation;
    return true;
  };

  let view: EditorDefaultView;
  if (langInfo.defaultView && isViewSupported(langInfo.defaultView)) {
    view = langInfo.defaultView;
  } else if (langInfo.supportsDiagram) {
    view = "diagram";
  } else if (langInfo.supports3d) {
    view = "3d";
  } else if (langInfo.supportsSimulation) {
    view = "simulation";
  } else {
    view = "inspector";
  }

  const isSplit = view === "code" ? false : (langInfo.defaultSplit ?? true);
  return { view, isSplit };
}

export function detectLanguageFromFilename(filename: string): string {
  const lower = filename.trim().toLowerCase();
  for (const lang of ALL_EDITOR_LANGUAGES) {
    if (lower.endsWith(`.${lang.ext}`)) return lang.id;
  }
  for (const lang of ALL_EDITOR_LANGUAGES) {
    for (const ext of lang.extensions) {
      if (lower.endsWith(ext.toLowerCase())) return lang.id;
    }
  }
  return "modelica";
}

/**
 * Companion-file extensions owned by a specific active dialect when present inside a
 * multi-file workspace (resolves ambiguous extensions like `.dat`, `.inp`, `.mod`,
 * `.cfg`, `.cif`, `.xml`, `.k`, `.net`, `.sim`, `.sub`, `.txt` without misrouting).
 */
const DIALECT_OWNED_COMPANION_EXTS: Readonly<Record<string, readonly string[]>> = {
  ampl: [".mod", ".dat", ".run", ".ampl"],
  comtrade: [".cfg", ".dat", ".cff", ".hdr", ".inf"],
  cgmes: [".cgmes", ".xml", ".rdf"],
  chemkin: [".inp", ".dat", ".therm", ".tran"],
  modflow: [
    ".nam",
    ".dis",
    ".dis6",
    ".npf",
    ".npf6",
    ".ic",
    ".ic6",
    ".chd",
    ".chd6",
    ".wel",
    ".wel6",
    ".riv",
    ".riv6",
    ".drn",
    ".sto",
    ".rch",
    ".tdis",
    ".oc",
    ".bas",
    ".lpf",
    ".pcg",
  ],
  "hec-ras": [".prj", ".g01", ".g02", ".f01", ".f02", ".u01", ".p01"],
  "hec-hms": [".hms", ".basin", ".met", ".control", ".gage"],
  energyplus: [".idf", ".epjson", ".epw"],
  eclipse: [".data", ".grdecl", ".inc", ".ecl"],
  intersect: [".ixf", ".ixpy"],
  tnavigator: [".tnav"],
  cmg: [".cmg"],
  nexus: [".fcs", ".nx"],
  tough: [".tgh", ".tough", ".dat", "mesh", "incon"],
  psse: [".raw", ".dyr", ".seq", ".sav", ".con", ".mon", ".sub"],
  pslf: [".epc", ".dyd"],
  pscad: [".pscx", ".pslx", ".pswx", ".psmx", ".tli"],
  opendss: [".dss"],
  spice: [".sp", ".cir", ".net", ".lib", ".sub", ".inc", ".mod"],
  atp: [".atp", ".lib", ".pch", ".dat"],
  "verilog-a": [".va", ".vams", ".h"],
  verilog: [".v", ".vh", ".sv"],
  vhdl: [".vhd", ".vhdl"],
  scl: [".scd", ".icd", ".ssd", ".cid", ".iid"],
  ssp: [".ssd", ".ssv", ".ssm", ".ssp"],
  obj: [".obj", ".mtl"],
  rinex: [".obs", ".nav", ".rnx"],
  plot3d: [".xyz", ".q", ".p3d"],
  kicad: [".kicad_pcb", ".kicad_sch", ".kicad_pro", ".kicad_sym", ".kicad_mod"],
  gerber: [".gbr", ".gtl", ".gbl", ".g2l", ".g3l", ".gts", ".gbs", ".gto", ".gbo", ".gko", ".drl", ".xln"],
  gtfs: [".gtfs", ".txt"],
  "dicom-rt": [".rtplan", ".dcm.json", ".dicom-rt", ".json"],
  jsbsim: [".jsbsim", ".xml"],
  "iucr-cif": [".cif"],
  pdb: [".pdb", ".ent", ".cif", ".mmcif"],
  cif: [".cif"],
  nmodl: [".mod", ".nmodl"],
  nmtran: [".ctl", ".mod", ".nmtran"],
  doe2: [".inp", ".bdl"],
  fea: [".inp", ".fea", ".bdf", ".fem", ".dat", ".k"],
  lsdyna: [".k", ".key", ".dyn"],
  cfd: [".su2", ".cfg", ".cfd", ".foam"],
  apdl: [".apdl", ".mac", ".inp"],
  topas: [".topas", ".tps", ".mac"],
  adams: [".adm", ".acf", ".cmd"],
  simpack: [".spck", ".sim", ".sub"],
  gensys: [".tsimf", ".runf", ".sub", ".gen"],
  simscript: [".sim", ".inc"],
  gams: [".gms", ".inc"],
  epanet: [".inp", ".net", ".epanet"],
  swmm: [".swmm", ".inp", ".dat"],
  trnsys: [".dck", ".tm2"],
  relap5: [".r5", ".i", ".relap"],
  mcnp: [".mcnp", ".inc", ".i"],
  melcor: [".mel", ".inc"],
  atopile: [".ato", ".yaml", ".yml"],
  asn1: [".asn", ".asn1"],
  autosar: [".arxml"],
  automationml: [".aml", ".caex"],
  oscal: [".oscal", ".oscal.json", ".oscal.yaml", ".oscal.yml", ".oscal.xml", ".json"],
  owl2: [".owl", ".ofn", ".ttl", ".rdf", ".owl2"],
  urdf: [".urdf", ".xacro", ".sdf"],
  usd: [".usd", ".usda", ".usdz"],
  scad: [".scad"],
  sysml2: [".sysml", ".kerml", ".sysml2"],
  modelica: [".mo", ".mos", ".msim", "package.order"],
  c: [".c", ".h"],
  fortran: [".f90", ".f95", ".f03", ".f08", ".f", ".for", ".inc"],
  cellml: [".cellml"],
  antimony: [".ant", ".antimony"],
  sbol: [".sbol", ".sbol3"],
  magicdraw: [".mdzip", ".mdxml", ".xmi"],
  waterml: [".waterml", ".xml"],
  genbank: [".gb", ".gbk", ".genbank", ".fasta", ".fa"],
  smiles: [".smi", ".smiles", ".ism", ".sdf"],
  molfile: [".mol", ".sdf"],
  febio: [".feb", ".scn"],
  nifti: [".nii", ".nii.json", ".nifti", ".nrrd", ".nhdr"],
  igtl: [".igtl", ".igtl.json", ".plus.xml"],
  opensim: [".osim", ".mot", ".trc"],
  optical: [".sor", ".opt", ".openroadm.json"],
  ran: [".adf", ".msi", ".pat", ".pla"],
  sel: [".rdb", ".txt"],
  gridlabd: [".glm", ".player"],
  ocpp: [".ocpp", ".ocpp.json"],
  openadr: [".oadr", ".openadr.xml"],
  ccsds: [".oem", ".opm", ".omm", ".ocm", ".tdm", ".xtce", ".ndm"],
  simulink: [".mdl", ".slx", ".m"],
  twentysim: [".emx", ".20sim"],
  lps: [".lps", ".lpsx"],
  olga: [".opi", ".olga", ".key", ".tab"],
};

/**
 * Resolves the LSP language ID for a companion file inside a multi-file workspace,
 * respecting the active project dialect first to prevent shared-extension collisions
 * (e.g. AMPL `.dat` being misrouted to FEA, or CGMES `.xml` being downgraded to generic XML).
 */
export function resolveCompanionFileLanguage(filename: string, activeDialect?: string | null): string {
  const clean = filename.trim();
  const lower = clean.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  const baseName = lower.split("/").pop() ?? lower;
  const normDialect = activeDialect?.trim().toLowerCase() ?? "";

  if (normDialect) {
    const ownedExts = DIALECT_OWNED_COMPANION_EXTS[normDialect];
    if (ownedExts) {
      for (const token of ownedExts) {
        if (token.startsWith(".")) {
          if (lower.endsWith(token)) return normDialect;
        } else if (baseName === token) {
          return normDialect;
        }
      }
    }
    const activeInfo = EDITOR_LANGUAGE_MAP.get(normDialect);
    if (activeInfo) {
      if (lower.endsWith(`.${activeInfo.ext.toLowerCase()}`)) return activeInfo.id;
      for (const ext of activeInfo.extensions) {
        if (lower.endsWith(ext.toLowerCase())) return activeInfo.id;
      }
    }
  }

  // Unambiguous cross-language companion files (e.g. .xodr inside openscenario, .sbml inside sedml, .ttl/.owl inside sparql, .csv data)
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "csv";
  if (lower.endsWith(".xodr")) return "opendrive";
  if (lower.endsWith(".xosc")) return "openscenario";
  if (lower.endsWith(".sbml")) return "sbml";
  if (lower.endsWith(".cellml")) return "cellml";
  if (lower.endsWith(".ttl") || lower.endsWith(".ofn") || lower.endsWith(".owl")) return "owl2";
  if (lower.endsWith(".rq")) return "sparql";
  if (lower.endsWith(".mo") || lower.endsWith(".mos")) return "modelica";
  if (lower.endsWith(".sysml") || lower.endsWith(".kerml")) return "sysml2";
  if (lower.endsWith(".f90") || lower.endsWith(".f")) return "fortran";
  if (lower.endsWith(".qif")) return "qif";
  if (lower.endsWith(".step") || lower.endsWith(".stp")) return "step";
  if (lower.endsWith(".stl")) return "stl";
  if (lower.endsWith(".sp") || lower.endsWith(".cir")) return "spice";
  if (lower.endsWith(".urdf") || lower.endsWith(".xacro")) return "urdf";
  if (lower.endsWith(".st")) return "plcopen";
  if (lower.endsWith(".sedml")) return "sedml";
  if (lower.endsWith(".smi")) return "smiles";
  if (lower.endsWith(".sin")) return "sinda";
  if (lower.endsWith(".nii.json")) return "nifti";

  if (lower.includes(".")) {
    const detected = detectLanguageFromFilename(clean);
    if (detected !== "modelica" || lower.endsWith(".mo") || lower.endsWith(".mos") || lower.endsWith(".msim")) {
      return detected;
    }
  }
  return normDialect || "modelica";
}
