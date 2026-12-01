// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * Computational chemistry, power interchange, hydrology, seismic, and astronomy fault catalogs.
 */
export const CHEM_POWER_EARTH_ASTRO_FAULTS: Record<string, readonly FaultDefinition[]> = {
  chemkin: [
    {
      id: "undeclared-species-in-rxn",
      title: "Reaction references undeclared SPECIES",
      description: "Reaction uses CH4_MISSING absent from SPECIES block (CK-SPEC)",
      category: "semantic",
      code: "CK-SPEC",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "  CH4_MISSING + O2 <=> OH + H    1.0E+13  0.00  5000.0\n",
      },
    },
    {
      id: "unbalanced-elements",
      title: "Elementally unbalanced CHEMKIN reaction",
      description: "Reaction H2 + O2 <=> H2O fails oxygen conservation (CK-STOICH)",
      category: "physics",
      code: "CK-STOICH",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "  H2 + O2 <=> H2O                2.0E+12  0.00  3000.0\n",
      },
    },
    {
      id: "negative-preexponential",
      title: "Negative Arrhenius pre-exponential A",
      description: "Pre-exponential factor -1.5E+13 must be non-negative (CK-RATE)",
      category: "physics",
      code: "CK-RATE",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "  H + OH <=> H2O                -1.5E+13  0.00  0.0\n",
      },
    },
    {
      id: "malformed-arrhenius-line",
      title: "Missing beta and Ea Arrhenius coefficients",
      description: "Reaction line omits required temperature exponent and activation energy (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "  H + O2 (+M) <=> HO2            1.0E+12\n",
      },
    },
  ],

  molfile: [
    {
      id: "dangling-bond-atom",
      title: "Bond references out-of-range atom index",
      description: "V2000 bond line references atom 99 beyond the 5-atom block (MOL-BOND)",
      category: "topology",
      code: "MOL-BOND",
      anchor: {
        fallbackRegex: /^M {2}END\b/m,
        position: "before",
        snippet: "  1 99  1  0  0  0  0\n",
      },
    },
    {
      id: "invalid-bond-order",
      title: "Invalid V2000 bond order code 9",
      description: "Bond type 9 is outside valid MDL V2000 bond orders 1..8 (MOL-ORDER)",
      category: "physics",
      code: "MOL-ORDER",
      anchor: {
        fallbackRegex: /^M {2}END\b/m,
        position: "before",
        snippet: "  1  2  9  0  0  0  0\n",
      },
    },
    {
      id: "self-loop-bond",
      title: "Self-loop bond on atom 3",
      description: "Bond connects atom 3 to itself forming an invalid graph loop (MOL-SELF)",
      category: "topology",
      code: "MOL-SELF",
      anchor: {
        fallbackRegex: /^M {2}END\b/m,
        position: "before",
        snippet: "  3  3  1  0  0  0  0\n",
      },
    },
    {
      id: "malformed-property-line",
      title: "Out-of-bounds formal charge in M  CHG",
      description: "Atom 1 formal charge +6 exceeds valid range [-4, +4] before M  END (MOL5002)",
      category: "physics",
      code: "MOL5002",
      anchor: {
        fallbackRegex: /^M {2}END\b/m,
        position: "before",
        snippet: "M  CHG  1   1   6\n",
      },
    },
  ],

  gaussian: [
    {
      id: "invalid-spin-multiplicity",
      title: "Invalid zero spin multiplicity",
      description: "Route Link1 specifies charge/multiplicity '0 0' (multiplicity must be >= 1) (GAUSS-SPIN)",
      category: "physics",
      code: "GAUSS-SPIN",
      anchor: {
        position: "after",
        snippet: "\n\n--Link1--\n#p HF/STO-3G\n\nSpin parity mismatch\n\n0 0\nH 0.0 0.0 0.0",
      },
    },
    {
      id: "dangling-zmat-ref",
      title: "Z-matrix references nonexistent atom 99",
      description: "Internal coordinate atom references undefined Z-matrix row 99 (GAUSS-ZMAT)",
      category: "topology",
      code: "GAUSS-ZMAT",
      anchor: {
        position: "after",
        snippet: "\nH 99 1.09 1 109.5",
      },
    },
    {
      id: "negative-bond-length",
      title: "Negative Z-matrix bond length",
      description: "Bond distance -0.96 Angstrom violates positive geometry metric (GAUSS-DIST)",
      category: "physics",
      code: "GAUSS-DIST",
      anchor: {
        position: "after",
        snippet: "\nO 1 -0.96 2 104.5",
      },
    },
    {
      id: "unknown-element-symbol",
      title: "Unknown atomic element symbol Xz",
      description: "Z-matrix line specifies invalid chemical symbol Xz (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\nXz 1 1.20 2 120.0",
      },
    },
  ],

  "ieee-cdf": [
    {
      id: "dangling-branch-bus",
      title: "Branch connects to nonexistent bus 999",
      description: "BRANCH DATA record connects Bus 2 to undeclared Bus 999 (CDF-BUS)",
      category: "topology",
      code: "CDF-BUS",
      anchor: {
        fallbackRegex: /^-999\s*\nEND OF DATA/m,
        position: "before",
        snippet: "2 999 1 1 1 0 0.01 0.05 0.01 100 100 100 0 0 1.0 0.0 0.0 0.0 0.0 0.0 0.0\n",
      },
    },
    {
      id: "out-of-range-voltage",
      title: "Overvoltage bus magnitude (1.85 pu)",
      description: "Bus 4 final voltage 1.85 pu exceeds IEEE CDF operating envelope (CDF-VOLT)",
      category: "physics",
      code: "CDF-VOLT",
      anchor: {
        fallbackRegex: /^-999\s*\nBRANCH DATA FOLLOWS/m,
        position: "before",
        snippet: '4 "FAULT4" 1 1 0 1.85 0.0 50.0 10.0 0.0 0.0 230.0 1.85 0.0 0.0 0.0 0.0 0\n',
      },
    },
    {
      id: "negative-branch-impedance",
      title: "Negative branch R and X impedance",
      description: "Branch 1-3 defines non-physical negative resistance and reactance (CDF-IMP)",
      category: "physics",
      code: "CDF-IMP",
      anchor: {
        fallbackRegex: /^-999\s*\nEND OF DATA/m,
        position: "before",
        snippet: "1 3 1 1 1 0 -0.02 -0.05 0.01 100 100 100 0 0 1.0 0.0 0.0 0.0 0.0 0.0 0.0\n",
      },
    },
    {
      id: "malformed-cdf-card",
      title: "Self-loop branch on Bus 2",
      description: "BRANCH DATA record connects Bus 2 directly back to Bus 2 (CDF3001)",
      category: "topology",
      code: "CDF3001",
      anchor: {
        fallbackRegex: /^-999\s*\nEND OF DATA/m,
        position: "before",
        snippet: "2 2 1 1 1 0 0.01 0.05 0.01 100 100 100 0 0 1.0 0.0 0.0 0.0 0.0 0.0 0.0\n",
      },
    },
  ],

  hec1: [
    {
      id: "negative-basin-area",
      title: "Negative subbasin drainage area",
      description: "BA card specifies non-physical negative drainage area -4.5 sq mi (HEC1-AREA)",
      category: "physics",
      code: "HEC1-AREA",
      anchor: {
        fallbackRegex: /^ZZ\b/m,
        position: "before",
        snippet: "KK  SUBBASIN_FAULT\nBA  -4.5\n",
      },
    },
    {
      id: "invalid-curve-number",
      title: "SCS Curve Number exceeds 100",
      description: "LS card specifies SCS Curve Number 125.0 outside (0, 100] (HEC13002)",
      category: "physics",
      code: "HEC13002",
      anchor: {
        fallbackRegex: /^ZZ\b/m,
        position: "before",
        snippet: "KK  SUBBASIN_CN_FAULT\nBA  5.0\nLS  0.0   125.0\n",
      },
    },
    {
      id: "negative-muskingum-x",
      title: "Negative Muskingum weighting factor X",
      description: "RM routing card specifies Muskingum X = -0.15 outside [0, 0.5] (HEC1-MUSK)",
      category: "physics",
      code: "HEC1-MUSK",
      anchor: {
        fallbackRegex: /^ZZ\b/m,
        position: "before",
        snippet: "RM  3     1.5   -0.15\n",
      },
    },
    {
      id: "unknown-card-id",
      title: "Unrecognized HEC-1 card identifier",
      description: "Input card XX_INVALID_CARD is not a valid HEC-1 mnemonic (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^ZZ\b/m,
        position: "before",
        snippet: "XX_INVALID_CARD  BAD\n",
      },
    },
  ],

  hec2: [
    {
      id: "negative-manning-n",
      title: "Negative Manning roughness coefficient",
      description: "NC card specifies negative left-overbank roughness -0.035 (HEC2-N)",
      category: "physics",
      code: "HEC2-N",
      anchor: {
        fallbackRegex: /^EJ\b/m,
        position: "before",
        snippet: "NC  -0.035  0.035  0.030  0.10  0.30\n",
      },
    },
    {
      id: "non-monotonic-station",
      title: "Non-monotonic GR cross-section stations",
      description: "GR station coordinates (0.0, 25.0, 10.0) are not monotonically increasing (HEC2-GR)",
      category: "topology",
      code: "HEC2-GR",
      anchor: {
        fallbackRegex: /^EJ\b/m,
        position: "before",
        snippet: "X1  300.0    3    0.0  20.0  500.0 500.0 500.0\nGR  111.0  0.0  101.0  25.0  111.0  10.0\n",
      },
    },
    {
      id: "negative-discharge",
      title: "Negative channel discharge Q on QT card",
      description: "QT discharge table specifies negative flow rate -150.0 cfs (HEC25002)",
      category: "physics",
      code: "HEC25002",
      anchor: {
        fallbackRegex: /^EJ\b/m,
        position: "before",
        snippet: "QT  1   -150.0\n",
      },
    },
    {
      id: "malformed-card-code",
      title: "Unrecognized HEC-2 card mnemonic",
      description: "BAD_CARD before EJ is not a valid HEC-2 record code (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^EJ\b/m,
        position: "before",
        snippet: "BAD_CARD  1.0  2.0\n",
      },
    },
  ],

  segy: [
    {
      id: "invalid-sample-format",
      title: "Invalid 3-digit SEG-Y card prefix C999",
      description: "Textual header card prefix C999 exceeds C 1..C40 card range (SEGY1001)",
      category: "syntax",
      code: "SEGY1001",
      anchor: {
        position: "after",
        snippet: "\nC999 FORMAT: 99 (UNSUPPORTED SAMPLE ENCODING)",
      },
    },
    {
      id: "negative-sample-interval",
      title: "Zero seismic sample interval",
      description: "SAMPLE INTERVAL: 0 US violates strictly positive sampling period (SEGY4002)",
      category: "physics",
      code: "SEGY4002",
      anchor: {
        fallbackRegex: /^C 1 CLIENT:/m,
        position: "before",
        snippet: "C 1 SAMPLE INTERVAL: 0 US\n",
      },
    },
    {
      id: "inverted-offset-and-velocity",
      title: "Invalid 3-digit SEG-Y card prefix C099",
      description: "Textual header card prefix C099 violates C 1..C40 card framing (SEGY1001)",
      category: "syntax",
      code: "SEGY1001",
      anchor: {
        position: "after",
        snippet: "\nC099 OFFSET_M: 3200-150   WATER_VELOCITY_MPS: -1495.0",
      },
    },
    {
      id: "malformed-card-prefix",
      title: "Invalid SEG-Y EBCDIC card prefix CXX",
      description: "Textual header card prefix must be C01..C40 (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nCXX UNRECOGNIZED_HEADER_PREFIX",
      },
    },
  ],

  fits: [
    {
      id: "invalid-bitpix",
      title: "Non-standard FITS BITPIX value 24",
      description: "BITPIX must be one of 8, 16, 32, 64, -32, or -64 (FITS-BITPIX)",
      category: "type",
      code: "FITS-BITPIX",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "BITPIX  =                   24 / Invalid non-standard bit depth\n",
      },
    },
    {
      id: "negative-axis-dim",
      title: "Negative FITS NAXIS3 pixel count",
      description: "Axis dimension NAXIS3 = -512 must be non-negative (FITS-NAXIS)",
      category: "physics",
      code: "FITS-NAXIS",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "NAXIS3  =                 -512 / Negative axis extent\n",
      },
    },
    {
      id: "zero-bscale",
      title: "Degenerate zero BSCALE factor",
      description: "BSCALE = 0.0 collapses calibrated physical pixel values (FITS-SCALE)",
      category: "physics",
      code: "FITS-SCALE",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "BSCALE  =                  0.0 / Degenerate zero linear scale\n",
      },
    },
    {
      id: "unclosed-string-card",
      title: "Malformed FITS string keyword card",
      description: "Oversized keyword OBSERVER_ID with unterminated string fails FITS 4.0 card syntax (FITS1003)",
      category: "syntax",
      code: "FITS1003",
      anchor: {
        fallbackRegex: /^END\s*$/m,
        position: "before",
        snippet: "OBSERVER_ID= 'UNTERMINATED_STRING\n",
      },
    },
  ],
};
