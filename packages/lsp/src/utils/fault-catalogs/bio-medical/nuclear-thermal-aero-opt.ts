// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * Nuclear, thermal, aerospace, EM, and mathematical optimization fault catalogs.
 */
export const NUCLEAR_THERMAL_AERO_OPT_FAULTS: Record<string, readonly FaultDefinition[]> = {
  mcnp: [
    {
      id: "undefined-surface-ref",
      title: "Cell card references undefined surface -999",
      description: "Cell 4 Boolean region references nonexistent surface 999 (MCNP-SURF)",
      category: "topology",
      code: "MCNP-SURF",
      anchor: {
        fallbackRegex: /^\s*\n1 SO\b/m,
        position: "before",
        snippet: "4 1 -18.74 -999 IMP:N=1\n",
      },
    },
    {
      id: "undefined-material-ref",
      title: "Cell card references undefined material M99",
      description: "Cell 5 specifies material 99 not defined in data cards (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^\s*\n1 SO\b/m,
        position: "before",
        snippet: "5 99 -2.7 -2 IMP:N=1\n",
      },
    },
    {
      id: "negative-radius-surface",
      title: "Negative sphere surface radius",
      description: "Surface card SO -5.0 specifies non-physical negative radius (MCNP-GEOM)",
      category: "physics",
      code: "MCNP-GEOM",
      anchor: {
        fallbackRegex: /^\s*\nMODE N\b/m,
        position: "before",
        snippet: "3 SO -5.0\n",
      },
    },
    {
      id: "invalid-kcode-params",
      title: "Negative particle histories in KCODE",
      description: "Criticality source KCODE -100 specifies negative histories per cycle (MCNP-KCODE)",
      category: "physics",
      code: "MCNP-KCODE",
      anchor: {
        position: "after",
        snippet: "\nKCODE -100 1.0 10 50",
      },
    },
  ],

  melcor: [
    {
      id: "dangling-flow-volume",
      title: "Flow path references missing control volume",
      description: "FL_ID 'GhostPath' connects to undeclared control volume 999 (MEL-CVH)",
      category: "topology",
      code: "MEL-CVH",
      anchor: {
        position: "after",
        snippet: "\n  FL_ID 'GhostPath' 100 999 0.02",
      },
    },
    {
      id: "negative-flow-area",
      title: "Negative MELCOR flow path area",
      description: "Flow path 'NegAreaPath' defines negative cross-sectional area -0.05 (M8105)",
      category: "physics",
      code: "M8105",
      anchor: {
        position: "after",
        snippet: "\n  FL_ID 'NegAreaPath' 100 200 -0.05",
      },
    },
    {
      id: "negative-pressure-cvh",
      title: "Negative thermodynamic pressure in CVH",
      description: "Control volume BadVol specifies negative pressure -1.0e5 Pa (MEL-THERMO)",
      category: "physics",
      code: "MEL-THERMO",
      anchor: {
        fallbackRegex: /^FL_INPUT\b/m,
        position: "before",
        snippet: "  CV_ID 'BadVol' 300 NORMAL\n  CV_THR -1.0e5 300.0\n",
      },
    },
    {
      id: "unterminated-quote",
      title: "Unterminated MELCOR record string",
      description: "FL_ID name string lacks closing single quote (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n  FL_ID 'Unterminated 100 200 0.01",
      },
    },
  ],

  scale: [
    {
      id: "unknown-nuclide",
      title: "Negative ORIGEN neutron flux specification",
      description: "ORIGEN case(fault_flux) defines non-physical negative neutron flux -1.0e12 (SCL5002)",
      category: "physics",
      code: "SCL5002",
      anchor: {
        fallbackRegex: /^end\s*$/m,
        position: "before",
        snippet:
          "case(fault_flux) {\n  mat { units=atoms iso=[ u235=1.0e16 ] }\n  time { units=hours t=[ 1 2 ] }\n  flux=[ -1.0e12 0 ]\n}\n",
      },
    },
    {
      id: "negative-nuclide-conc",
      title: "Negative initial nuclide atom inventory",
      description: "Initial Xe-135 atom count in case(fault_neg) cannot be negative (SCL5003)",
      category: "physics",
      code: "SCL5003",
      anchor: {
        fallbackRegex: /^end\s*$/m,
        position: "before",
        snippet:
          "case(fault_neg) {\n  mat { units=atoms iso=[ xe135=-5.0e14 ] }\n  time { units=hours t=[ 1 6 ] }\n  flux=[ 0 0 ]\n}\n",
      },
    },
    {
      id: "non-monotonic-time",
      title: "Non-monotonic ORIGEN time grid",
      description: "Time array [ 10 5 1 ] decreases rather than increasing monotonically (SCALE-TIME)",
      category: "physics",
      code: "SCALE-TIME",
      anchor: {
        fallbackRegex: /^end\s*$/m,
        position: "before",
        snippet: "  time { units=hours t=[ 10 5 1 ] }\n",
      },
    },
    {
      id: "unclosed-block",
      title: "Unclosed SCALE case/mat block",
      description: "Missing closing braces in ORIGEN case block (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\ncase(broken) {\n  mat {",
      },
    },
  ],

  sinda: [
    {
      id: "dangling-conductor-node",
      title: "Conductor references missing thermal node",
      description: "Conductor 103 connects node 2 to undeclared node 999 (SINDA-NODE)",
      category: "topology",
      code: "SINDA-NODE",
      anchor: {
        position: "after",
        snippet: "\n  103, 2, 999, 5.0 $ missing target node",
      },
    },
    {
      id: "negative-capacitance",
      title: "Negative thermal node capacitance",
      description: "Diffusion node 5 specifies non-physical negative thermal mass -50.0 (SINDA-CAP)",
      category: "physics",
      code: "SINDA-CAP",
      anchor: {
        fallbackRegex: /^HEADER CONDUCTOR DATA\b/m,
        position: "before",
        snippet: "   5, 300.0, -50.0 $ negative thermal mass\n",
      },
    },
    {
      id: "negative-linear-conductance",
      title: "Negative linear thermal conductance",
      description: "Linear conductor 104 defines negative conductance -15.0 (SINDA-G)",
      category: "physics",
      code: "SINDA-G",
      anchor: {
        position: "after",
        snippet: "\n  104, 2, 3, -15.0",
      },
    },
    {
      id: "malformed-card",
      title: "Truncated SINDA conductor card",
      description: "Conductor record 105 terminates after trailing comma (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n  105, 2,",
      },
    },
  ],

  trasys: [
    {
      id: "negative-radius",
      title: "Negative TRASYS disk radius",
      description: "Surface BAD_DISK declares negative radius R=-2.0 (TRASYS-GEOM)",
      category: "physics",
      code: "TRASYS-GEOM",
      anchor: {
        fallbackRegex: /^END OF DATA\b/m,
        position: "before",
        snippet: "  S BAD_DISK DISK R=-2.0 NODE=4 PROP=0.5, 0.8\n",
      },
    },
    {
      id: "invalid-emissivity",
      title: "Optical emissivity exceeds unity",
      description: "Surface BAD_EMIS defines unphysical IR emissivity 1.45 > 1.0 (TRASYS-PROP)",
      category: "physics",
      code: "TRASYS-PROP",
      anchor: {
        fallbackRegex: /^END OF DATA\b/m,
        position: "before",
        snippet: "  S BAD_EMIS DISK R=1.0 NODE=5 PROP=0.5, 1.45\n",
      },
    },
    {
      id: "duplicate-surface-name",
      title: "Duplicate TRASYS surface identifier",
      description: "Redeclares surface name D1 in SURFACE DATA block (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        fallbackRegex: /^END OF DATA\b/m,
        position: "before",
        snippet: "  S D1 DISK R=0.5 NODE=6 PROP=0.3, 0.7\n",
      },
    },
    {
      id: "malformed-surface-card",
      title: "Incomplete TRASYS surface parameter",
      description: "Surface card BROKEN_SURF omits value after R= (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^END OF DATA\b/m,
        position: "before",
        snippet: "  S BROKEN_SURF DISK R=\n",
      },
    },
  ],

  nec2: [
    {
      id: "zero-wire-radius",
      title: "Zero-radius NEC2 wire segment",
      description: "Wire GW tag 2 specifies radius 0.0 causing singular kernel (NEC-RADIUS)",
      category: "physics",
      code: "NEC-RADIUS",
      anchor: {
        fallbackRegex: /^GE\b/m,
        position: "before",
        snippet: "GW 2 11 0 0 0.3 0 0 0.6 0.0\n",
      },
    },
    {
      id: "excite-nonexistent-tag",
      title: "EX card excites nonexistent wire tag",
      description: "Voltage source EX targets undeclared wire tag 99 (NEC-EX)",
      category: "topology",
      code: "NEC-EX",
      anchor: {
        fallbackRegex: /^RP\b/m,
        position: "before",
        snippet: "EX 0 99 1 0 1.0 0.0\n",
      },
    },
    {
      id: "negative-frequency",
      title: "Negative RF excitation frequency",
      description: "Frequency card FR specifies negative frequency -100.0 MHz (NEC-FREQ)",
      category: "physics",
      code: "NEC-FREQ",
      anchor: {
        fallbackRegex: /^EX\b/m,
        position: "before",
        snippet: "FR 0 1 0 0 -100.0 0\n",
      },
    },
    {
      id: "malformed-card",
      title: "Malformed NEC2 GW card fields",
      description: "GW geometry card lacks required coordinate and segment columns (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^EN\b/m,
        position: "before",
        snippet: "GW BAD_ARGS\n",
      },
    },
  ],

  datcom: [
    {
      id: "negative-mach",
      title: "Non-positive reference wing area SREF",
      description: "$OPTINS specifies non-positive reference area SREF=-10.0 (DAT4001)",
      category: "physics",
      code: "DAT4001",
      anchor: {
        fallbackRegex: /^NACA-/m,
        position: "before",
        snippet: " $OPTINS SREF=-10.0$\n",
      },
    },
    {
      id: "negative-root-chord",
      title: "Negative wing root chord CHRDR",
      description: "$WGPLNF defines non-physical negative root chord -1.0 (DATCOM-CHORD)",
      category: "physics",
      code: "DATCOM-CHORD",
      anchor: {
        fallbackRegex: /^NACA-/m,
        position: "before",
        snippet: " $WGPLNF CHRDR=-1.0, CHRDTP=2.0$\n",
      },
    },
    {
      id: "unknown-namelist",
      title: "Unknown DATCOM Fortran namelist",
      description: "References unrecognized namelist $GHOST_NAMELIST (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\n $GHOST_NAMELIST BAD_VAR=1.0$",
      },
    },
    {
      id: "unclosed-namelist",
      title: "Unclosed DATCOM namelist delimiter",
      description: "$SYNTHS namelist lacks terminating '$' delimiter (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n $SYNTHS XCG=0.25",
      },
    },
  ],

  cea: [
    {
      id: "negative-pressure",
      title: "Negative chamber pressure in CEA",
      description: "Problem statement specifies negative chamber pressure p,bar=-50.0 (CEA-PRESS)",
      category: "physics",
      code: "CEA-PRESS",
      anchor: {
        fallbackRegex: /^reactants\b/m,
        position: "before",
        snippet: "problem case=BAD_P rocket p,bar=-50.0 o/f=6.0\n",
      },
    },
    {
      id: "unknown-reactant",
      title: "Unknown thermo.inp reactant species",
      description: "Fuel species UNOBTANIUM(L) is absent from CEA thermodynamic database (CEA-SPECIES)",
      category: "semantic",
      code: "CEA-SPECIES",
      anchor: {
        fallbackRegex: /^output\b/m,
        position: "before",
        snippet: "  fuel=UNOBTANIUM(L) wt%=100 t(k)=300.0\n",
      },
    },
    {
      id: "negative-temperature",
      title: "Negative cryogenic reactant temperature",
      description: "Oxidizer temperature t(k)=-10.0 violates absolute zero bound (M8105)",
      category: "physics",
      code: "M8105",
      anchor: {
        fallbackRegex: /^output\b/m,
        position: "before",
        snippet: "  oxid=O2(L) wt%=100 t(k)=-10.0\n",
      },
    },
    {
      id: "malformed-problem-keyword",
      title: "Incomplete CEA problem key-value pair",
      description: "Key p,bar= lacks numerical pressure value (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nproblem case=unclosed p,bar=",
      },
    },
  ],

  gams: [
    {
      id: "undeclared-set-index",
      title: "Equation indexes undeclared GAMS set",
      description: "Sums over undeclared index set missing_set (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^Model\b/m,
        position: "before",
        snippet: "Equations bad_eq ; bad_eq .. sum(missing_set, x(missing_set)) =g= 1 ;\n",
      },
    },
    {
      id: "undefined-model-solve",
      title: "Solve references undefined GAMS model",
      description: "Solve statement targets undeclared model missing_model (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\nSolve missing_model using lp minimizing z ;",
      },
    },
    {
      id: "type-mismatch-scalar",
      title: "Parameter indexed over undefined GAMS set",
      description: "Declares parameter bad_param(missing_dom) referencing undeclared set missing_dom (GAMS2002)",
      category: "semantic",
      code: "GAMS2002",
      anchor: {
        fallbackRegex: /^Parameters\b/m,
        position: "before",
        snippet: "Parameters bad_param(missing_dom) ;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "Invalid GAMS Scalar identifier syntax",
      description: "Scalar declaration starts with numeric token 123_broken (GAMS1001)",
      category: "syntax",
      code: "GAMS1001",
      anchor: {
        position: "after",
        snippet: "\nScalar 123_broken / 42 / ;",
      },
    },
  ],

  mps: [
    {
      id: "undeclared-row-in-columns",
      title: "COLUMNS references undeclared MPS row",
      description: "Column X01 enters coefficient for undeclared row GHOST_ROW (MPS-ROW)",
      category: "semantic",
      code: "MPS-ROW",
      anchor: {
        fallbackRegex: /^RHS\b/m,
        position: "before",
        snippet: "    X01       GHOST_ROW      1.5\n",
      },
    },
    {
      id: "undeclared-row-in-rhs",
      title: "RHS references undeclared MPS row",
      description: "RHS1 sets right-hand side for missing constraint MISSING_CONSTR (MPS-RHS)",
      category: "topology",
      code: "MPS-RHS",
      anchor: {
        fallbackRegex: /^ENDATA\b/m,
        position: "before",
        snippet: "    RHS1      MISSING_CONSTR 50.0\n",
      },
    },
    {
      id: "invalid-row-sense",
      title: "Invalid MPS row sense indicator",
      description: "Row indicator 'Z' is not a valid MPS sense (N, L, G, E) (MPS-SENSE)",
      category: "type",
      code: "MPS-SENSE",
      anchor: {
        fallbackRegex: /^COLUMNS\b/m,
        position: "before",
        snippet: " Z  BAD_SENSE_ROW\n",
      },
    },
    {
      id: "missing-rhs-value",
      title: "Truncated MPS RHS data field",
      description: "RHS record omits required numerical right-hand side value (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^ENDATA\b/m,
        position: "before",
        snippet: "    RHS1      R09\n",
      },
    },
  ],

  "cplex-lp": [
    {
      id: "duplicate-constraint-name",
      title: "Duplicate LP constraint label",
      description: "Redeclares constraint label ASTRO_CAP in SUBJECT TO section (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        fallbackRegex: /^BOUNDS\b/m,
        position: "before",
        snippet: "  ASTRO_CAP: COSMO <= 10\n",
      },
    },
    {
      id: "inverted-variable-bounds",
      title: "Inverted LP variable bounds",
      description: "Lower bound 100 exceeds upper bound 20 on ASTRO (LP-BOUNDS)",
      category: "physics",
      code: "LP-BOUNDS",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "  100 <= ASTRO <= 20\n",
      },
    },
    {
      id: "nonlinear-term",
      title: "Bilinear product in linear LP constraint",
      description: "Constraint NONLIN_FAULT multiplies ASTRO * COSMO outside LP linearity (LP-NONLINEAR)",
      category: "type",
      code: "LP-NONLINEAR",
      anchor: {
        fallbackRegex: /^BOUNDS\b/m,
        position: "before",
        snippet: "  NONLIN_FAULT: ASTRO * COSMO <= 500\n",
      },
    },
    {
      id: "malformed-constraint",
      title: "Malformed LP constraint expression",
      description: "Missing variable term between '+' and '<=' operator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^BOUNDS\b/m,
        position: "before",
        snippet: "  BROKEN_ROW: ASTRO + <= 10\n",
      },
    },
  ],
};
