// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * CAD, CAM, FEA, CFD, and building energy fault catalogs.
 */
export const CAD_CAM_FEA_CFD_FAULTS: Record<string, readonly FaultDefinition[]> = {
  iges: [
    {
      id: "dangling-de-pointer",
      title: "Parameter record points to missing DE line",
      description: "Parameter record P 2 references nonexistent Directory Entry pointer 99 (IGES-DE)",
      category: "topology",
      code: "IGES-DE",
      anchor: {
        fallbackRegex: /^.*T\s+\d+\s*$/m,
        position: "before",
        snippet: "110,0.0,0.0,0.0,50.0,50.0,0.0;                                        99P      2\n",
      },
    },
    {
      id: "zero-length-line",
      title: "Degenerate zero-length IGES 110 Line",
      description: "Entity 110 has identical start and end coordinates (10,10,0) (IGES-DEGEN)",
      category: "physics",
      code: "IGES-DEGEN",
      anchor: {
        fallbackRegex: /^.*T\s+\d+\s*$/m,
        position: "before",
        snippet: "110,10.0,10.0,0.0,10.0,10.0,0.0;                                       1P      3\n",
      },
    },
    {
      id: "unknown-entity-type",
      title: "Unsupported IGES entity type 999",
      description: "Directory Entry pair uses invalid IGES entity type number 999 (IGES-ENTITY)",
      category: "semantic",
      code: "IGES-ENTITY",
      anchor: {
        fallbackRegex: /^.*P\s+1\s*$/m,
        position: "before",
        snippet:
          "     999       1       0       1       0       0       0       000000000D      3\n     999       0       0       1       0                                D      4\n",
      },
    },
    {
      id: "malformed-section-code",
      title: "Unrecognized 80-column IGES section card",
      description: "Record after Terminate card lacks valid column-73 section letter (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nBAD_IGES_CARD_NO_SECTION_CODE",
      },
    },
  ],

  dxf: [
    {
      id: "negative-circle-radius",
      title: "Negative DXF CIRCLE radius",
      description: "CIRCLE entity group 40 specifies non-physical negative radius -5.0 (DXF-RAD)",
      category: "physics",
      code: "DXF-RAD",
      anchor: {
        fallbackRegex: /^0\r?\nENDSEC\b/m,
        position: "before",
        snippet: "0\nCIRCLE\n8\nBORE\n10\n10.0\n20\n10.0\n40\n-5.0\n",
      },
    },
    {
      id: "zero-length-line",
      title: "Degenerate zero-length DXF LINE",
      description: "LINE entity has identical start and end coordinates (0.0, 0.0) (DXF-DEGEN)",
      category: "physics",
      code: "DXF-DEGEN",
      anchor: {
        fallbackRegex: /^0\r?\nENDSEC\b/m,
        position: "before",
        snippet: "0\nLINE\n8\nOUTER_PROFILE\n10\n0.0\n20\n0.0\n11\n0.0\n21\n0.0\n",
      },
    },
    {
      id: "undefined-block-insert",
      title: "INSERT references missing DXF block",
      description: "INSERT entity references undeclared block MISSING_BLOCK_NAME (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^0\r?\nENDSEC\b/m,
        position: "before",
        snippet: "0\nINSERT\n8\n0\n2\nMISSING_BLOCK_NAME\n10\n0.0\n20\n0.0\n",
      },
    },
    {
      id: "malformed-group-code",
      title: "Non-numeric DXF group code",
      description: "Group code pair before EOF contains non-integer code token (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^0\r?\nEOF\b/m,
        position: "before",
        snippet: "NOT_AN_INTEGER_GROUP_CODE\nBROKEN_ENTITY\n",
      },
    },
  ],

  gcode: [
    {
      id: "zero-feedrate-cut",
      title: "Zero feedrate on linear cutting move",
      description: "G01 linear interpolation move commands F0 feedrate (GCODE-FEED)",
      category: "physics",
      code: "GCODE-FEED",
      anchor: {
        fallbackRegex: /^M05\b/m,
        position: "before",
        snippet: "G01 X20 Y20 F0\n",
      },
    },
    {
      id: "negative-spindle-rpm",
      title: "Negative spindle speed S-5000",
      description: "Spindle speed word S must be non-negative (GCODE-RPM)",
      category: "physics",
      code: "GCODE-RPM",
      anchor: {
        fallbackRegex: /^M05\b/m,
        position: "before",
        snippet: "S-5000 M03\n",
      },
    },
    {
      id: "unsupported-g-code",
      title: "Conflicting modal G-codes in block",
      description: "Commands both rapid G00 and linear G01 motion in the same block (GC4002)",
      category: "semantic",
      code: "GC4002",
      anchor: {
        fallbackRegex: /^M05\b/m,
        position: "before",
        snippet: "G00 G01 X10 Y10\n",
      },
    },
    {
      id: "unclosed-comment",
      title: "Unclosed G-code parenthesized comment",
      description: "Toolpath comment lacks closing ')' delimiter before M30 (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^M30\b/m,
        position: "before",
        snippet: "(UNCLOSED TOOLPATH COMMENT\n",
      },
    },
  ],

  apt: [
    {
      id: "undeclared-point-ref",
      title: "GOTO references undeclared APT point",
      description: "Tool motion GOTO/P_MISSING targets undefined geometry symbol (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^FINI\b/m,
        position: "before",
        snippet: "GOTO/P_MISSING\n",
      },
    },
    {
      id: "negative-cutter-diam",
      title: "Negative APT CUTTER diameter",
      description: "Cutter definition CUTTER/-12.5 specifies negative tool diameter (APT-CUTTER)",
      category: "physics",
      code: "APT-CUTTER",
      anchor: {
        fallbackRegex: /^FINI\b/m,
        position: "before",
        snippet: "CUTTER/-12.5\n",
      },
    },
    {
      id: "zero-feedrate",
      title: "Zero APT FEDRAT command",
      description: "Feedrate FEDRAT/0.0 stalls tool motion along contour (APT-FEDRAT)",
      category: "physics",
      code: "APT-FEDRAT",
      anchor: {
        fallbackRegex: /^FINI\b/m,
        position: "before",
        snippet: "FEDRAT/0.0, MMPM\n",
      },
    },
    {
      id: "unclosed-nested-geom",
      title: "Unclosed nested APT POINT expression",
      description: "Nested geometric expression omits closing parenthesis (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^FINI\b/m,
        position: "before",
        snippet: "L2 = LINE/P0, (POINT/10.0, 20.0\n",
      },
    },
  ],

  lsdyna: [
    {
      id: "dangling-material-ref",
      title: "*PART references missing MID 999",
      description: "FaultPart references nonexistent *MAT_* identifier 999 (LSDYNA-MAT)",
      category: "topology",
      code: "LSDYNA-MAT",
      anchor: {
        fallbackRegex: /^\*END\b/m,
        position: "before",
        snippet: "*PART\nFaultPart\n         2         1       999         0         0         0         0         0\n",
      },
    },
    {
      id: "negative-density",
      title: "Negative material mass density",
      description: "*MAT_ELASTIC card 2 defines negative mass density -7850.0 (LSDYNA-MAT)",
      category: "physics",
      code: "LSDYNA-MAT",
      anchor: {
        fallbackRegex: /^\*END\b/m,
        position: "before",
        snippet: "*MAT_ELASTIC\n         2   -7850.0  2.10E+11      0.30\n",
      },
    },
    {
      id: "invalid-poisson-ratio",
      title: "Poisson ratio exceeds 0.50 bound",
      description: "Isotropic *MAT_ELASTIC Poisson ratio 0.65 violates thermodynamic stability (LSDYNA-NU)",
      category: "physics",
      code: "LSDYNA-NU",
      anchor: {
        fallbackRegex: /^\*END\b/m,
        position: "before",
        snippet: "*MAT_ELASTIC\n         3    7850.0  2.10E+11      0.65\n",
      },
    },
    {
      id: "malformed-keyword",
      title: "*PART references undefined *SECTION card",
      description: "FaultPartSec references nonexistent *SECTION ID 999 (LSD3003)",
      category: "topology",
      code: "LSD3003",
      anchor: {
        fallbackRegex: /^\*END\b/m,
        position: "before",
        snippet:
          "*PART\nFaultPartSec\n         4       999         1         0         0         0         0         0\n",
      },
    },
  ],

  apdl: [
    {
      id: "undeclared-param",
      title: "Undeclared APDL scalar parameter",
      description: "MP command references undefined density parameter MISSING_RHO (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^FINISH\b/m,
        position: "before",
        snippet: "MP, DENS, 1, MISSING_RHO\n",
      },
    },
    {
      id: "negative-youngs-modulus",
      title: "Negative Young's modulus EX",
      description: "Material 2 defines non-physical negative elastic modulus -2.1E11 (APDL-MAT)",
      category: "physics",
      code: "APDL-MAT",
      anchor: {
        fallbackRegex: /^FINISH\b/m,
        position: "before",
        snippet: "MP, EX, 2, -2.1E11\n",
      },
    },
    {
      id: "invalid-poisson-ratio",
      title: "Poisson ratio PRXY exceeds 0.5",
      description: "Isotropic material 2 specifies unstable PRXY = 0.75 (APDL-NU)",
      category: "physics",
      code: "APDL-NU",
      anchor: {
        fallbackRegex: /^FINISH\b/m,
        position: "before",
        snippet: "MP, PRXY, 2, 0.75\n",
      },
    },
    {
      id: "malformed-command",
      title: "Malformed APDL slash command",
      description: "Unclosed parenthesis in APDL command arguments (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^FINISH\b/m,
        position: "before",
        snippet: "/PREP7_BROKEN,,(\n",
      },
    },
  ],

  plot3d: [
    {
      id: "non-positive-grid-dim",
      title: "Non-positive PLOT3D block dimensions",
      description: "Structured block dimensions (0, -4, 5) must be strictly positive integers (P3D2001)",
      category: "physics",
      code: "P3D2001",
      anchor: {
        position: "replace-match",
        replacePattern: /^4 3 2$/m,
        snippet: "0 -4 5",
      },
    },
    {
      id: "negative-mach-number",
      title: "Inverted PLOT3D cell Jacobian",
      description: "Negative k=1 Z-plane coordinates invert hexahedral cell volumes (P3D3001)",
      category: "physics",
      code: "P3D3001",
      anchor: {
        position: "replace-match",
        replacePattern: /0\.1 0\.1 0\.1 0\.1\r?\n0\.1 0\.1 0\.1 0\.1\r?\n0\.1 0\.1 0\.1 0\.1/,
        snippet: "-0.1 -0.1 -0.1 -0.1\n-0.1 -0.1 -0.1 -0.1\n-0.1 -0.1 -0.1 -0.1",
      },
    },
    {
      id: "nan-coordinate",
      title: "NaN coordinate in PLOT3D grid",
      description: "Curvilinear grid contains NaN floating-point coordinate (PLOT3D-NAN)",
      category: "type",
      code: "PLOT3D-NAN",
      anchor: {
        position: "after",
        snippet: "\n0.5000 NaN 0.0000",
      },
    },
    {
      id: "malformed-grid-token",
      title: "Non-numeric token in PLOT3D stream",
      description: "Invalid non-float token BAD_FLOAT_TOKEN in coordinate block (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nBAD_FLOAT_TOKEN",
      },
    },
  ],

  trnsys: [
    {
      id: "negative-timestep",
      title: "Negative TRNSYS simulation timestep",
      description: "SIMULATION directive specifies negative timestep -0.5 hr (TRNSYS-DT)",
      category: "physics",
      code: "TRNSYS-DT",
      anchor: {
        fallbackRegex: /^TOLERANCES\b/m,
        position: "before",
        snippet: "SIMULATION 0 24 -0.5\n",
      },
    },
    {
      id: "dangling-unit-input",
      title: "TRNSYS INPUTS links to missing UNIT",
      description: "Unit 2 input 999,1 references nonexistent UNIT 999 (TRNSYS-LINK)",
      category: "topology",
      code: "TRNSYS-LINK",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "UNIT 2 TYPE 99 MissingLink\nINPUTS 1\n  999,1\n  0.0\n",
      },
    },
    {
      id: "param-count-mismatch",
      title: "TRNSYS PARAMETERS count mismatch",
      description: "Declares PARAMETERS 5 but supplies only 2 values (TRNSYS-PAR)",
      category: "semantic",
      code: "TRNSYS-PAR",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "UNIT 3 TYPE 4 BadParamCount\nPARAMETERS 5\n  1.0 2.0\n",
      },
    },
    {
      id: "malformed-deck-line",
      title: "Malformed TRNSYS UNIT declaration",
      description: "UNIT card omits numeric unit ID and TYPE specification (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "UNIT BROKEN_ID\n",
      },
    },
  ],

  doe2: [
    {
      id: "undeclared-material-layer",
      title: "LAYERS references undefined MATERIAL",
      description: "Wall FAULT_WALL references undeclared material NON_EXISTENT_FOAM (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^END\s*\.\./m,
        position: "before",
        snippet: '"FAULT_WALL" = LAYERS\n  MATERIAL = ("BRICK", "NON_EXISTENT_FOAM") ..\n',
      },
    },
    {
      id: "negative-thickness",
      title: "Negative BDL material thickness",
      description: "Material BAD_MAT specifies negative THICKNESS = -0.05 (DOE2-THICK)",
      category: "physics",
      code: "DOE2-THICK",
      anchor: {
        fallbackRegex: /^END\s*\.\./m,
        position: "before",
        snippet: '"BAD_MAT" = MATERIAL\n  TYPE = PROPERTIES\n  THICKNESS = -0.05 CONDUCTIVITY = 1.0 ..\n',
      },
    },
    {
      id: "negative-resistance",
      title: "Negative thermal resistance R-value",
      description: "Insulation BAD_INSUL specifies negative RESISTANCE = -1.50 (DOE2-RVAL)",
      category: "physics",
      code: "DOE2-RVAL",
      anchor: {
        fallbackRegex: /^END\s*\.\./m,
        position: "before",
        snippet: '"BAD_INSUL" = MATERIAL\n  TYPE = RESISTANCE RESISTANCE = -1.50 ..\n',
      },
    },
    {
      id: "missing-double-dot",
      title: "Missing DOE-2 BDL '..' terminator",
      description: "MATERIAL command omits required '..' statement terminator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^END\s*\.\./m,
        position: "before",
        snippet: '"UNTERMINATED" = MATERIAL\n  TYPE = PROPERTIES\n',
      },
    },
  ],
};
