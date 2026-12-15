// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Multi-fault catalog entries for the 19 heritage engineering, telemetry, nuclear,
 * spectroscopy, 3D mesh, and firmware data formats.
 */
export const HERITAGE_DATA_FORMATS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  netcdf: [
    {
      id: "non-positive-dim",
      title: "Non-positive NetCDF dimension",
      description: "Declares a zero-sized CDL dimension violating positive dimension bounds (NC3001)",
      category: "semantic",
      code: "NC3001",
      anchor: {
        fallbackRegex: /\bvariables:/,
        position: "before",
        snippet: "  fault_zero_dim = 0 ;\n",
      },
    },
    {
      id: "undefined-dim-var",
      title: "Undefined dimension & fill-value mismatch",
      description:
        "Declares a variable referencing an undefined dimension with mismatched _FillValue type (NC2004 / NC5005)",
      category: "type",
      code: "NC2004",
      anchor: {
        fallbackRegex: /\bdata:/,
        position: "before",
        snippet: '  float fault_pressure(missing_dim) ;\n    fault_pressure:_FillValue = "bad_fill" ;\n',
      },
    },
    {
      id: "undefined-data-var",
      title: "Undeclared variable in data section",
      description: "Assigns CDL data values to an undeclared variable ghost_flux (NC4002)",
      category: "semantic",
      code: "NC4002",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: "  ghost_flux = 1.0, 2.0, 3.0 ;\n",
      },
    },
    {
      id: "malformed-data-statement",
      title: "Malformed CDL data assignment",
      description: "Injects a trailing comma syntax error in the CDL data section (NC1001)",
      category: "syntax",
      code: "NC1001",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: "  broken_data = 1.0, ;\n",
      },
    },
  ],

  "nasa-cdf": [
    {
      id: "duplicate-global-attr",
      title: "Duplicate global attribute",
      description: "Redeclares existing #GLOBALattributes entry 'Project' in CDF skeleton (NCDF2004)",
      category: "semantic",
      code: "NCDF2004",
      anchor: {
        fallbackRegex: /#GLOBALattributes\b/,
        position: "after",
        snippet: '\n  "Project" 0: CDF_CHAR { "DUPLICATE_MMS" }',
      },
    },
    {
      id: "invalid-cdf-type",
      title: "Invalid CDF variable data type",
      description: "Uses unsupported data type CDF_BOGUS_FLOAT99 in #variables (NCDF3001)",
      category: "type",
      code: "NCDF3001",
      anchor: {
        fallbackRegex: /#variables\b/,
        position: "after",
        snippet: '\n  "FaultScalar" CDF_BOGUS_FLOAT99 1 0:[] T',
      },
    },
    {
      id: "duplicate-variable",
      title: "Duplicate CDF variable declaration",
      description: "Redeclares variable 'B_GSE_DUP' in #variables (NCDF2003)",
      category: "semantic",
      code: "NCDF2003",
      anchor: {
        position: "after",
        snippet: '\n  "B_GSE_DUP" CDF_REAL4 1 1:[3] T T\n  "B_GSE_DUP" CDF_REAL4 1 1:[3] T T',
      },
    },
    {
      id: "syntax-malformed-var",
      title: "Malformed CDF variable record",
      description: "Appends a truncated CDF skeleton variable entry (NCDF1001)",
      category: "syntax",
      code: "NCDF1001",
      anchor: {
        position: "after",
        snippet: '\n  "BrokenAttr" 0: CDF_CHAR { "unclosed',
      },
    },
  ],

  grib: [
    {
      id: "unsupported-edition",
      title: "Unsupported GRIB edition",
      description: "Changes GRIB indicator section to unsupported edition 99 (GRIB1003)",
      category: "semantic",
      code: "GRIB1003",
      anchor: {
        position: "replace-match",
        replacePattern: /edition=1\b/,
        fallbackRegex: /edition=1\b/,
        snippet: "edition=99",
      },
    },
    {
      id: "invalid-pds-metadata",
      title: "Invalid PDS parameter & reference date",
      description: "Injects out-of-range WMO parameter code and invalid PDS date (GRIB2001 / GRIB2002)",
      category: "type",
      code: "GRIB2001",
      anchor: {
        fallbackRegex: /decimalScale\s*=\s*0\b/,
        position: "after",
        snippet: '\n    parameter = 999\n    date = "2026-13-45T99:00"',
      },
    },
    {
      id: "invalid-gds-bounds",
      title: "Invalid GDS geographic bounds",
      description: "Injects out-of-range latitude/longitude coordinates in GDS (GRIB3002)",
      category: "physics",
      code: "GRIB3002",
      anchor: {
        fallbackRegex: /lon2\s*=\s*-98\.0\b/,
        position: "after",
        snippet: "\n    lat1 = 120.0\n    lon1 = 210.0",
      },
    },
    {
      id: "invalid-bds-packing",
      title: "Invalid BDS bit-width & NaN grid data",
      description: "Appends BDS with bit-width 64 (> 32) and non-finite NaN grid values (GRIB4001 / GRIB5003)",
      category: "syntax",
      code: "GRIB4001",
      anchor: {
        position: "after",
        snippet: "\n  BDS {\n    bitsPerValue = 64\n    values = [NaN, 5500.0]\n  }",
      },
    },
  ],

  bufr: [
    {
      id: "invalid-descriptor",
      title: "Invalid WMO BUFR descriptor",
      description: "Adds descriptor 999999 with invalid F=9 and X=99 classes (BUFR2001 / BUFR2002)",
      category: "semantic",
      code: "BUFR2001",
      anchor: {
        fallbackRegex: /\]\s*(?=\r?\n\s*DATA\b)/,
        position: "before",
        snippet: ", 999999",
      },
    },
    {
      id: "subset-count-mismatch",
      title: "BUFR subset count mismatch",
      description: "Appends an undeclared SUBSET 2 violating Section 3 SUBSETS = 1 (BUFR4001)",
      category: "topology",
      code: "BUFR4001",
      anchor: {
        position: "after",
        snippet: "\n  SUBSET 2 { PRESSURE_PA=50000 TEMP_K=258.4 WIND_DIR=275 WIND_SPD=24.5 }",
      },
    },
    {
      id: "physical-bounds-violation",
      title: "Meteorological bounds violation",
      description:
        "Appends subset with negative pressure, extreme temperature, and negative wind speed (BUFR5001 / BUFR5004)",
      category: "physics",
      code: "BUFR5001",
      anchor: {
        position: "after",
        snippet: "\n  SUBSET 3 { PRESSURE_PA=-100 TEMP_K=999.9 WIND_DIR=450 WIND_SPD=-15.0 }",
      },
    },
    {
      id: "syntax-unclosed-subset",
      title: "Malformed unclosed BUFR subset",
      description: "Appends an unclosed SUBSET block syntax error (BUFR1001)",
      category: "syntax",
      code: "BUFR1001",
      anchor: {
        position: "after",
        snippet: "\n  SUBSET_FAULT { INVALID_TOKEN = ???",
      },
    },
  ],

  "usgs-dem": [
    {
      id: "profile-sample-mismatch",
      title: "Profile sample count mismatch",
      description: "Appends a Type B profile declaring 6 samples while providing only 2 elevations (DEM5002)",
      category: "semantic",
      code: "DEM5002",
      anchor: {
        position: "after",
        snippet: "\nPROFILE 1 3 6 1 510060.0 4120000.0 1245.0 1245.0 1280.0\n  1245 1260",
      },
    },
    {
      id: "elevation-out-of-bounds",
      title: "Elevation outside profile min/max bounds",
      description: "Appends a profile with elevations exceeding declared min/max bounds (DEM5001)",
      category: "physics",
      code: "DEM5001",
      anchor: {
        position: "after",
        snippet: "\nPROFILE 1 4 4 1 510090.0 4120000.0 1240.0 1240.0 1270.0\n  1240 9999 -500 1270",
      },
    },
    {
      id: "negative-type-c-rmse",
      title: "Negative Type C RMSE statistic",
      description: "Appends a Type C accuracy record with negative RMSE value -2.5 (DEM5005)",
      category: "physics",
      code: "DEM5005",
      anchor: {
        position: "after",
        snippet: "\nTYPE_C 1 -2.5 1.0 0.5 4 1 1.2 1.2 0.8 4",
      },
    },
    {
      id: "syntax-malformed-profile",
      title: "Malformed Type B profile header",
      description: "Appends a malformed PROFILE record with non-numeric header fields (DEM1001)",
      category: "syntax",
      code: "DEM1001",
      anchor: {
        position: "after",
        snippet: "\nPROFILE BAD_COL_HEADER NaN",
      },
    },
  ],

  hdf4: [
    {
      id: "duplicate-sds-ref",
      title: "Duplicate HDF4 tag/ref identifier",
      description: "Declares an SDS sharing REF=10 with existing dataset LST (HDF2001)",
      category: "semantic",
      code: "HDF2001",
      anchor: {
        position: "after",
        snippet:
          '\n  SDS DuplicateRefSensor TYPE=FLOAT32 REF=10 UNIT="K"\n    DIM lat = 2\n    DIM lon = 2\n    DATA [1.0, 2.0, 3.0, 4.0]\n  END',
      },
    },
    {
      id: "non-positive-dim",
      title: "Non-positive SDS dimension",
      description: "Declares an SDS with zero-sized dimension DIM lat = 0 (HDF3002)",
      category: "type",
      code: "HDF3002",
      anchor: {
        position: "after",
        snippet:
          '\n  SDS BadDimGrid TYPE=FLOAT32 REF=99 UNIT="K"\n    DIM lat = 0\n    DIM lon = 2\n    DATA [290.0, 291.0]\n  END',
      },
    },
    {
      id: "sds-data-count-mismatch",
      title: "SDS shape mismatch & NaN values",
      description: "Declares 2x2 SDS with only 2 data elements including NaN (HDF5001 / HDF5005)",
      category: "physics",
      code: "HDF5001",
      anchor: {
        position: "after",
        snippet:
          '\n  SDS ShapeMismatch TYPE=FLOAT32 REF=98 UNIT="K"\n    DIM lat = 2\n    DIM lon = 2\n    DATA [295.0, NaN]\n  END',
      },
    },
    {
      id: "unclosed-sds-block",
      title: "Unclosed HDF4 SDS block",
      description: "Appends a truncated SDS block with malformed DIM syntax and missing END (HDF1001)",
      category: "syntax",
      code: "HDF1001",
      anchor: {
        position: "after",
        snippet: '\n  SDS UnclosedDataset TYPE=FLOAT32 REF=97 UNIT="K"\n    DIM x = bad_size\n    DATA [1.0, 2.0',
      },
    },
  ],

  arinc429: [
    {
      id: "invalid-octal-label",
      title: "Invalid ARINC 429 octal label",
      description: "Declares label 999 containing non-octal digit 9 (A4292001)",
      category: "semantic",
      code: "A4292001",
      anchor: {
        position: "after",
        snippet: "\nLABEL 999 INVALID_OCTAL ENCODING BNR RANGE 1000 RESOLUTION 0.5 UNITS deg RATE 10",
      },
    },
    {
      id: "negative-resolution",
      title: "Negative BNR resolution",
      description: "Declares a BNR word definition with negative scaling resolution -0.05 (A4291001)",
      category: "physics",
      code: "A4291001",
      anchor: {
        position: "after",
        snippet: "\nLABEL 210 PITCH_ANGLE ENCODING BNR RANGE 180 RESOLUTION -0.05 UNITS deg RATE 20",
      },
    },
    {
      id: "missing-units-rate",
      title: "Missing UNITS value and RATE field",
      description: "Declares a LABEL entry omitting the UNITS attribute value and transmission RATE (A4291001)",
      category: "syntax",
      code: "A4291001",
      anchor: {
        position: "after",
        snippet: "\nLABEL 212 ROLL_ANGLE ENCODING BNR RANGE 180 RESOLUTION 0.05 UNITS",
      },
    },
    {
      id: "duplicate-label",
      title: "Duplicate ARINC 429 octal label",
      description: "Redeclares already defined octal label 203 (SDI 0) on the same bus (A4292002)",
      category: "semantic",
      code: "A4292002",
      anchor: {
        position: "after",
        snippet: "\nLABEL 203 ALTITUDE_DUP ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 20",
      },
    },
  ],

  nmea0183: [
    {
      id: "invalid-xor-checksum",
      title: "Invalid NMEA-0183 XOR checksum",
      description: "Appends a $GPGGA sentence with corrupt *FF XOR checksum (NMEA2001)",
      category: "semantic",
      code: "NMEA2001",
      anchor: {
        position: "after",
        snippet: "\n$GPGGA,123520.00,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*FF",
      },
    },
    {
      id: "out-of-range-latitude",
      title: "Out-of-range NMEA latitude",
      description: "Appends a $GPGGA sentence with invalid latitude 9999.000,N (> 90 deg) (NMEA3001)",
      category: "physics",
      code: "NMEA3001",
      anchor: {
        position: "after",
        snippet: "\n$GPGGA,123521.00,9999.000,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*62",
      },
    },
    {
      id: "malformed-talker-sentence",
      title: "Malformed talker sentence",
      description: "Appends a malformed $BAD sentence missing checksum delimiter (NMEA1001)",
      category: "syntax",
      code: "NMEA1001",
      anchor: {
        position: "after",
        snippet: "\n$BAD,123522.00,NO_STAR_CHECKSUM_TRUNC",
      },
    },
    {
      id: "void-gps-fix",
      title: "Void GNSS receiver fix status",
      description: "Appends a $GPRMC sentence flagged with 'V' (navigation receiver warning) (NMEA5001)",
      category: "semantic",
      code: "NMEA5001",
      anchor: {
        position: "after",
        snippet: "\n$GPRMC,123523.00,V,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*5A",
      },
    },
  ],

  rinex: [
    {
      id: "missing-obs-header-field",
      title: "Missing # / TYPES OF OBSERV header",
      description: "Removes the mandatory '# / TYPES OF OBSERV' RINEX header record (RNX5005)",
      category: "semantic",
      code: "RNX5005",
      anchor: {
        position: "replace-match",
        replacePattern: /^.*#\s*\/\s*TYPES OF OBSERV\r?\n?/m,
        fallbackRegex: /^.*#\s*\/\s*TYPES OF OBSERV\r?\n?/m,
        snippet: "",
      },
    },
    {
      id: "malformed-epoch-timestamp",
      title: "Malformed RINEX epoch timestamp",
      description: "Appends an observation epoch with invalid month 99, day 45, and hour 25 (RNX1001)",
      category: "syntax",
      code: "RNX1001",
      anchor: {
        position: "after",
        snippet:
          "\n 26 99 45 25 61 99.0000000  0  1G07\n  21483910.452 7  16742018.120 7  21483912.110    21483915.840",
      },
    },
    {
      id: "invalid-satellite-prn",
      title: "Invalid GNSS satellite PRN",
      description: "Appends an epoch referencing non-existent constellation PRN Z99 (RNX3002)",
      category: "semantic",
      code: "RNX3002",
      anchor: {
        position: "after",
        snippet:
          "\n 26  6 15 12  0 30.0000000  0  1Z99\n  21483910.452 7  16742018.120 7  21483912.110    21483915.840",
      },
    },
    {
      id: "out-of-range-pseudorange",
      title: "Out-of-range pseudorange observable",
      description: "Appends a GNSS epoch with unphysical 999,999 km pseudorange (RNX5001)",
      category: "physics",
      code: "RNX5001",
      anchor: {
        position: "after",
        snippet:
          "\n 26  6 15 12  1  0.0000000  0  1G07\n  21483910.452 7  16742018.120 7  999999999.000   21483915.840",
      },
    },
  ],

  irig106: [
    {
      id: "duplicate-tmats-attr",
      title: "Duplicate TMATS attribute code",
      description: "Redeclares P-1\\D1 bit-rate attribute code in TMATS stream (IRIG2001)",
      category: "semantic",
      code: "IRIG2001",
      anchor: {
        position: "after",
        snippet: "\nP-1\\D1:512000;",
      },
    },
    {
      id: "word-pos-out-of-bounds",
      title: "Word position exceeds minor frame length",
      description: "Assigns measurement GYRO_PITCH to word position 99 (> P-1\\MF1=14) (IRIG3001)",
      category: "topology",
      code: "IRIG3001",
      anchor: {
        position: "after",
        snippet: "\nD-1\\MN-1-2:GYRO_PITCH;\nD-1\\WP-1-2:99;\nD-1\\WI-1-2:1;",
      },
    },
    {
      id: "invalid-word-length",
      title: "Invalid PCM common word length",
      description: "Declares PCM stream P-2 with invalid 128-bit common word length (IRIG5003)",
      category: "type",
      code: "IRIG5003",
      anchor: {
        position: "after",
        snippet: "\nP-2\\DLN:PCM_AUX;\nP-2\\D1:64000;\nP-2\\F1:128;",
      },
    },
    {
      id: "missing-semicolon",
      title: "Unterminated TMATS attribute line",
      description: "Appends a TMATS attribute missing its mandatory ';' terminator (IRIG1001)",
      category: "syntax",
      code: "IRIG1001",
      anchor: {
        position: "after",
        snippet: "\nD-1\\MN-1-3:UNTERMINATED_TMATS_ATTR",
      },
    },
  ],

  endf6: [
    {
      id: "invalid-mat-mf-mt",
      title: "Invalid ENDF-6 MF/MT card numbers",
      description: "Appends an 80-column card with illegal ENDF-6 file number MF=99 (ENDF2002)",
      category: "semantic",
      code: "ENDF2002",
      anchor: {
        position: "after",
        snippet: "\n 9.223500+4 2.330250+2          0          0          0          0922899102    1",
      },
    },
    {
      id: "malformed-endf-float",
      title: "Malformed ENDF-6 card width & float field",
      description: "Appends an over-80-column card with malformed float token '1.23BAD+02' (ENDF1001)",
      category: "syntax",
      code: "ENDF1001",
      anchor: {
        position: "after",
        snippet: "\n 1.23BAD+02 5.850900+2          0          0          0          09228 3 18    5  OVERFLOW",
      },
    },
    {
      id: "negative-cross-section",
      title: "Negative nuclear cross-section",
      description: "Inserts an MF=3 MT=2 TAB1 cross-section with unphysical negative sigma -150.0 b (ENDF3002)",
      category: "physics",
      code: "ENDF3002",
      anchor: {
        fallbackRegex: /^.{66}9228\s+0\s+0\b[^\n]*\r?\n.{66}\s+0\s+0\s+0/m,
        position: "before",
        snippet:
          " 9.223500+4 2.330250+2          0          0          0          09228 3  2    1\n" +
          " 0.000000+0 0.000000+0          0          0          1          39228 3  2    2\n" +
          "          3          2                                            9228 3  2    3\n" +
          " 2.530000-2-1.500000+2 1.000000+3 7.310000+0 2.000000+6 1.280000+09228 3  2    4\n" +
          " 0.000000+0 0.000000+0          0          0          0          09228 3  099999\n",
      },
    },
    {
      id: "missing-send-card",
      title: "Missing SEND section terminator",
      description: "Inserts an MF=3 MT=102 radiative capture section without a SEND (MT=0) card (ENDF1002)",
      category: "syntax",
      code: "ENDF1002",
      anchor: {
        fallbackRegex: /^.{66}9228\s+0\s+0\b[^\n]*\r?\n.{66}\s+0\s+0\s+0/m,
        position: "before",
        snippet:
          " 9.223500+4 2.330250+2          0          0          0          19228 3102    1\n" +
          " 0.000000+0 0.000000+0          0          0          1          19228 3102    2\n" +
          "          1          2                                            9228 3102    3\n" +
          " 2.530000-2 4.120000+1                                            9228 3102    4\n",
      },
    },
  ],

  "jcamp-dx": [
    {
      id: "non-positive-yfactor",
      title: "Non-positive ##YFACTOR= scaling",
      description: "Injects negative ##YFACTOR=-0.01 violating positive scaling rules (JDX4002)",
      category: "physics",
      code: "JDX4002",
      anchor: {
        fallbackRegex: /##XYDATA=/,
        position: "before",
        snippet: "##YFACTOR=-0.01\n",
      },
    },
    {
      id: "npoints-mismatch",
      title: "##NPOINTS= count mismatch",
      description: "Appends extra XYDATA points causing actual point count to exceed ##NPOINTS=7 (JDX3001)",
      category: "semantic",
      code: "JDX3001",
      anchor: {
        fallbackRegex: /##XYDATA=[^\n]*/,
        position: "after",
        snippet: "\n1680 9 14 21",
      },
    },
    {
      id: "non-numeric-xydata",
      title: "Non-numeric XYDATA ordinate",
      description: "Injects an invalid non-numeric token BAD_NUM inside XYDATA block (JDX1001)",
      category: "syntax",
      code: "JDX1001",
      anchor: {
        fallbackRegex: /##XYDATA=[^\n]*/,
        position: "after",
        snippet: "\n1670 12 BAD_NUM 18",
      },
    },
    {
      id: "missing-end-marker",
      title: "Missing ##END= Labeled Data Record",
      description: "Removes the mandatory closing ##END= record from the JCAMP-DX block (JDX2004)",
      category: "syntax",
      code: "JDX2004",
      anchor: {
        position: "replace-match",
        replacePattern: /##END=\s*$/,
        fallbackRegex: /##END=\s*$/,
        snippet: "",
      },
    },
  ],

  "iucr-cif": [
    {
      id: "duplicate-cell-tag",
      title: "Duplicate & non-positive unit cell length",
      description: "Redeclares _cell_length_a with negative length -5.4309 A (ICIF2002 / ICIF4001)",
      category: "semantic",
      code: "ICIF2002",
      anchor: {
        fallbackRegex: /\bloop_\b/,
        position: "before",
        snippet: "_cell_length_a                   -5.4309\n",
      },
    },
    {
      id: "loop-column-mismatch",
      title: "CIF loop_ column count mismatch",
      description: "Appends an atom site loop row with 3 values for 4 declared columns (ICIF3001)",
      category: "type",
      code: "ICIF3001",
      anchor: {
        position: "after",
        snippet: "\n  Si2 0.2500 0.2500",
      },
    },
    {
      id: "overlapping-unknown-atom",
      title: "Overlapping atom & unknown element symbol",
      description: "Places unknown atom Zz9 at (0,0,0) overlapping Si1 (ICIF5003 / ICIF5006)",
      category: "physics",
      code: "ICIF5003",
      anchor: {
        position: "after",
        snippet: "\n  Zz9 0.0000 0.0000 0.0000",
      },
    },
    {
      id: "unterminated-cif-string",
      title: "Unterminated STAR/CIF string value",
      description: "Appends a data item with an unclosed single-quoted string literal (ICIF1001)",
      category: "syntax",
      code: "ICIF1001",
      anchor: {
        position: "after",
        snippet: "\n_audit_creation_method           'unclosed_cif_string",
      },
    },
  ],

  stl: [
    {
      id: "degenerate-colinear-facet",
      title: "Degenerate colinear facet & zero normal",
      description: "Inserts a zero-area colinear triangle with zero normal vector (STL3001 / STL5005)",
      category: "physics",
      code: "STL3001",
      anchor: {
        fallbackRegex: /\bendsolid\b/,
        position: "before",
        snippet:
          "  facet normal 0.0 0.0 0.0\n" +
          "    outer loop\n" +
          "      vertex 0.0 0.0 0.0\n" +
          "      vertex 5.0 0.0 0.0\n" +
          "      vertex 10.0 0.0 0.0\n" +
          "    endloop\n" +
          "  endfacet\n",
      },
    },
    {
      id: "nan-vertex-coord",
      title: "NaN vertex coordinate",
      description: "Inserts a facet containing a non-finite NaN vertex coordinate (STL2001)",
      category: "type",
      code: "STL2001",
      anchor: {
        fallbackRegex: /\bendsolid\b/,
        position: "before",
        snippet:
          "  facet normal 0.0 0.0 1.0\n" +
          "    outer loop\n" +
          "      vertex NaN 0.0 0.0\n" +
          "      vertex 1.0 0.0 0.0\n" +
          "      vertex 0.0 1.0 0.0\n" +
          "    endloop\n" +
          "  endfacet\n",
      },
    },
    {
      id: "unclosed-facet",
      title: "Unclosed facet without endfacet",
      description: "Inserts an ASCII STL facet block missing its closing endfacet keyword (STL1001)",
      category: "syntax",
      code: "STL1001",
      anchor: {
        fallbackRegex: /\bendsolid\b/,
        position: "before",
        snippet:
          "  facet normal 0.0 1.0 0.0\n" +
          "    outer loop\n" +
          "      vertex 0.0 0.0 0.0\n" +
          "      vertex 1.0 0.0 0.0\n" +
          "      vertex 0.0 0.0 1.0\n" +
          "    endloop\n",
      },
    },
    {
      id: "mismatched-endsolid",
      title: "Mismatched endsolid identifier",
      description: "Renames closing endsolid identifier so it mismatches solid header (STL1002)",
      category: "syntax",
      code: "STL1002",
      anchor: {
        position: "replace-match",
        replacePattern: /\bendsolid\s+\S+\s*$/,
        fallbackRegex: /\bendsolid\s+\S+\s*$/,
        snippet: "endsolid wrong_mesh_name",
      },
    },
  ],

  obj: [
    {
      id: "out-of-bounds-face-index",
      title: "Out-of-bounds vertex index",
      description: "References out-of-range vertex indices f 999 998 997 (OBJ2002)",
      category: "topology",
      code: "2002",
      anchor: {
        position: "after",
        snippet: "\nf 999 998 997",
      },
    },
    {
      id: "zero-vector-normal",
      title: "Degenerate zero-area face",
      description: "Declares a degenerate zero-area face with repeated vertex index f 1 1 1 (OBJ3002)",
      category: "physics",
      code: "3002",
      anchor: {
        position: "after",
        snippet: "\nf 1 1 1",
      },
    },
    {
      id: "malformed-vertex-coord",
      title: "Malformed vertex coordinate",
      description: "Appends a vertex directive with non-numeric coordinate token (OBJ1001)",
      category: "syntax",
      code: "1001",
      anchor: {
        position: "after",
        snippet: "\nv 1.0 not_a_float 0.0",
      },
    },
    {
      id: "zero-based-index",
      title: "Zero-based face index",
      description: "Uses illegal 0-based vertex index in face directive f 0 1 2 (OBJ2001)",
      category: "semantic",
      code: "2001",
      anchor: {
        position: "after",
        snippet: "\nf 0 1 2",
      },
    },
  ],

  ihex: [
    {
      id: "bad-checksum-record",
      title: "Intel HEX checksum mismatch",
      description: "Inserts a data record with corrupted checksum byte 0x00 before EOF (IHEX2001)",
      category: "semantic",
      code: "IHEX2001",
      anchor: {
        fallbackRegex: /:00000001FF\s*$/,
        position: "before",
        snippet: ":04002000DEADBEEF00\n",
      },
    },
    {
      id: "invalid-record-type",
      title: "Unsupported Intel HEX record type 99",
      description: "Inserts a record with unsupported record type 0x99 before EOF (IHEX3001)",
      category: "type",
      code: "IHEX3001",
      anchor: {
        fallbackRegex: /:00000001FF\s*$/,
        position: "before",
        snippet: ":02003099AABBD0\n",
      },
    },
    {
      id: "truncated-record",
      title: "Truncated Intel HEX record",
      description: "Inserts a record declaring 16 bytes but truncated after 4 bytes before EOF (IHEX1003)",
      category: "syntax",
      code: "IHEX1003",
      anchor: {
        fallbackRegex: /:00000001FF\s*$/,
        position: "before",
        snippet: ":10004000AABBCCDD\n",
      },
    },
    {
      id: "overlapping-address",
      title: "Overlapping Intel HEX address range",
      description: "Inserts a valid data record overwriting already programmed address 0x0000 (IHEX5001)",
      category: "topology",
      code: "IHEX5001",
      anchor: {
        fallbackRegex: /:00000001FF\s*$/,
        position: "before",
        snippet: ":04000000DEADBEEFC4\n",
      },
    },
  ],

  srec: [
    {
      id: "bad-s1-checksum",
      title: "Motorola S1 checksum mismatch",
      description: "Inserts an S1 data record with corrupted checksum 0x00 before S5 (SREC2001)",
      category: "semantic",
      code: "SREC2001",
      anchor: {
        fallbackRegex: /^S5[0-9A-Fa-f]+/m,
        position: "before",
        snippet: "S1070020DEADBEEF00\n",
      },
    },
    {
      id: "invalid-byte-count",
      title: "S-Record byte count mismatch",
      description: "Inserts an S1 record declaring byte count 0x1F with truncated payload (SREC2002)",
      category: "syntax",
      code: "SREC2002",
      anchor: {
        fallbackRegex: /^S5[0-9A-Fa-f]+/m,
        position: "before",
        snippet: "S11F0030AABBCCDD\n",
      },
    },
    {
      id: "mismatched-s5-count",
      title: "Mismatched S5 record count",
      description: "Inserts an S5 count record declaring 0x0099 (153) data records before S9 (SREC3002)",
      category: "semantic",
      code: "SREC3002",
      anchor: {
        fallbackRegex: /^S9[0-9A-Fa-f]+/m,
        position: "before",
        snippet: "S503009963\n",
      },
    },
    {
      id: "reserved-record-type",
      title: "Reserved Motorola S4 record type",
      description: "Inserts a reserved S4 record before S9 termination (SREC3001)",
      category: "type",
      code: "SREC3001",
      anchor: {
        fallbackRegex: /^S9[0-9A-Fa-f]+/m,
        position: "before",
        snippet: "S4030000FC\n",
      },
    },
  ],

  jedec: [
    {
      id: "fuse-address-out-of-bounds",
      title: "JEDEC fuse address out of bounds",
      description: "Writes 16 fuses starting at L2040 exceeding QF2048 fuse array limit (JED4001)",
      category: "semantic",
      code: "JED4001",
      anchor: {
        fallbackRegex: /^C[0-9A-Fa-f]{4}\*/m,
        position: "before",
        snippet: "L2040 0101010101010101*\n",
      },
    },
    {
      id: "overlapping-fuse-write",
      title: "Overlapping JEDEC fuse write",
      description: "Overwrites fuse range L0016..L0031 already programmed by L0000 (JED4002)",
      category: "topology",
      code: "JED4002",
      anchor: {
        fallbackRegex: /^C[0-9A-Fa-f]{4}\*/m,
        position: "before",
        snippet: "L0016 1111111100000000*\n",
      },
    },
    {
      id: "vector-length-mismatch",
      title: "JEDEC test vector width mismatch",
      description: "Adds a V0001 test vector with 12 pins instead of declared QP20 (JED5001)",
      category: "type",
      code: "JED5001",
      anchor: {
        fallbackRegex: /^C[0-9A-Fa-f]{4}\*/m,
        position: "before",
        snippet: "V0001 01010101HLHL*\n",
      },
    },
    {
      id: "missing-field-delimiter",
      title: "Missing JESD3 '*' field delimiter",
      description: "Inserts a fuse field missing its mandatory '*' terminator before ETX (JED1002)",
      category: "syntax",
      code: "JED1002",
      anchor: {
        // eslint-disable-next-line no-control-regex
        fallbackRegex: /\x03[0-9A-Fa-f]{4}\s*$/,
        position: "before",
        snippet: "L0064 01010101\n",
      },
    },
  ],

  asn1: [
    {
      id: "undefined-type-ref",
      title: "Undefined ASN.1 type reference",
      description: "References undeclared ASN.1 type NonExistentAsnType inside a SEQUENCE (ASN12004)",
      category: "semantic",
      code: "ASN12004",
      anchor: {
        fallbackRegex: /\bEND\b\s*$/,
        position: "before",
        snippet: "FaultPayload ::= SEQUENCE {\n  sensorRef NonExistentAsnType\n}\n\n",
      },
    },
    {
      id: "invalid-integer-range",
      title: "Inverted ASN.1 INTEGER range constraint",
      description: "Declares an INTEGER constraint (65535..1) where lower bound exceeds upper bound (ASN14002)",
      category: "type",
      code: "ASN14002",
      anchor: {
        fallbackRegex: /\bEND\b\s*$/,
        position: "before",
        snippet: "FaultRange ::= INTEGER (65535..1)\n\n",
      },
    },
    {
      id: "duplicate-type-def",
      title: "Duplicate ASN.1 type definition",
      description: "Redeclares GooseHeader in the same module scope (ASN12001)",
      category: "semantic",
      code: "ASN12001",
      anchor: {
        fallbackRegex: /\bEND\b\s*$/,
        position: "before",
        snippet: "GooseHeader ::= SEQUENCE {\n  dupField BOOLEAN\n}\n\n",
      },
    },
    {
      id: "syntax-unclosed-seq",
      title: "Unclosed ASN.1 SEQUENCE definition",
      description: "Introduces a SEQUENCE missing its closing '}' delimiter (ASN11001)",
      category: "syntax",
      code: "ASN11001",
      anchor: {
        fallbackRegex: /\bEND\b\s*$/,
        position: "before",
        snippet: "BrokenType ::= SEQUENCE {\n  missingBrace INTEGER\n\n",
      },
    },
  ],

  "asam-osi": [
    {
      id: "non-positive-dimensions",
      title: "Non-positive bounding box dimension",
      description: "Sets vehicle bounding box length to -1.5 m violating positivity bounds (M9757)",
      category: "physics",
      code: "M9757",
      anchor: {
        fallbackRegex: /"length":\s*4\.72/,
        replacePattern: /"length":\s*4\.72/,
        position: "replace-match",
        snippet: '"length": -1.5',
      },
    },
    {
      id: "missing-host-vehicle",
      title: "Missing host vehicle ID reference",
      description: "Points hostVehicleId to an object ID absent from movingObject[] (M9753)",
      category: "semantic",
      code: "M9753",
      anchor: {
        fallbackRegex: /"hostVehicleId":\s*\{\s*"value":\s*1\s*\}/,
        replacePattern: /"hostVehicleId":\s*\{\s*"value":\s*1\s*\}/,
        position: "replace-match",
        snippet: '"hostVehicleId": { "value": 999 }',
      },
    },
    {
      id: "malformed-osi-json",
      title: "Malformed OSI JSON schema",
      description: "Inserts an unclosed array syntax error before closing JSON brace (M9751)",
      category: "syntax",
      code: "M9751",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: '  , "faultFrame": [\n',
      },
    },
  ],

  "can-dbc": [
    {
      id: "invalid-physical-range",
      title: "Inverted signal physical range",
      description: "Swaps signal physical bounds so min > max (M9606)",
      category: "type",
      code: "M9606",
      anchor: {
        fallbackRegex: /\[(?:-450\|450|-400\|400)\]/,
        replacePattern: /\[(?:-450\|450|-400\|400)\]/,
        position: "replace-match",
        snippet: "[450|-450]",
      },
    },
    {
      id: "unknown-ecu-node",
      title: "Undeclared ECU receiver node",
      description: "Adds a signal received by undeclared ECU node GhostECU (M9605)",
      category: "semantic",
      code: "M9605",
      anchor: {
        fallbackRegex: /SG_\s+(?:TorqueCmdL|TargetTorque_Nm)[^\n]*/,
        position: "after",
        snippet: '\n SG_ GhostSignal : 56|8@1+ (1,0) [0|255] "" GhostECU',
      },
    },
    {
      id: "overlapping-signal-bits",
      title: "Overlapping CAN signal bit range",
      description: "Packs a second signal colliding with DriveEnable (M9602)",
      category: "physics",
      code: "M9602",
      anchor: {
        fallbackRegex: /SG_\s+DriveEnable[^\n]*/,
        position: "after",
        snippet: '\n SG_ OverlapSig : 24|8@1+ (1,0) [0|255] "" Inverter',
      },
    },
    {
      id: "duplicate-message-id",
      title: "Duplicate CAN message ID",
      description: "Declares a second BO_ frame reusing arbitration ID 256 (M9601)",
      category: "semantic",
      code: "M9601",
      anchor: {
        fallbackRegex: /SG_\s+(?:DcBusVoltage_V|IGBT_Temp_C)[^\n]*/,
        position: "after",
        snippet: '\n\nBO_ 256 Duplicate_Cmd: 8 VCU\n SG_ DupSig : 0|8@1+ (1,0) [0|255] "" Inverter',
      },
    },
  ],

  mcap: [
    {
      id: "unknown-schema-id",
      title: "Unknown MCAP schema reference",
      description: "References non-existent schemaId 99 in channel /ego/imu (M9705)",
      category: "semantic",
      code: "M9705",
      anchor: {
        fallbackRegex: /"schemaId":\s*2\b/,
        replacePattern: /"schemaId":\s*2\b/,
        position: "replace-match",
        snippet: '"schemaId": 99',
      },
    },
    {
      id: "duplicate-channel-id",
      title: "Duplicate MCAP channel ID",
      description: "Adds a duplicate channel entry reusing channel id 1 (M9704)",
      category: "semantic",
      code: "M9704",
      anchor: {
        fallbackRegex: /"channels":\s*\[/,
        position: "after",
        snippet: '\n    { "id": 1, "topic": "/ego/dup", "messageEncoding": "cdr", "schemaId": 1 },',
      },
    },
    {
      id: "malformed-mcap-manifest",
      title: "Malformed MCAP manifest syntax",
      description: "Inserts an unclosed array syntax error at end of manifest (M9701)",
      category: "syntax",
      code: "M9701",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: '  , "brokenChunk": [\n',
      },
    },
  ],

  mdf4: [
    {
      id: "missing-master-channel",
      title: "Missing MDF4 master time channel",
      description: "Clears timeChannel on Powertrain_100Hz group (M9653)",
      category: "semantic",
      code: "M9653",
      anchor: {
        fallbackRegex: /"timeChannel":\s*"Time_s"/,
        replacePattern: /"timeChannel":\s*"Time_s"/,
        position: "replace-match",
        snippet: '"timeChannel": ""',
      },
    },
    {
      id: "invalid-bit-layout",
      title: "Unsupported MDF4 channel data type",
      description: "Assigns invalid dataType 'bogus128' to channel PackTemp_C (M9656)",
      category: "type",
      code: "M9656",
      anchor: {
        fallbackRegex: /"PackTemp_C",\s*"unit":\s*"degC",\s*"dataType":\s*"float64"/,
        replacePattern: /"dataType":\s*"float64"/,
        position: "replace-match",
        snippet: '"dataType": "bogus128"',
      },
    },
    {
      id: "malformed-mdf4-manifest",
      title: "Malformed MDF4 manifest syntax",
      description: "Inserts an unclosed object syntax error in the MDF4 manifest (M9651)",
      category: "syntax",
      code: "M9651",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: '  , "brokenGroup": {\n',
      },
    },
  ],

  a2l: [
    {
      id: "missing-ecu-address",
      title: "Invalid ASAP2 ECU address",
      description: "Replaces ECU_ADDRESS with a malformed hex literal (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet:
          '\n  /begin MEASUREMENT FAULT_SIGNAL "" UWORD NO_COMPU_METHOD 0 0 0 65535 ECU_ADDRESS 0xZZZZ /end MEASUREMENT',
      },
    },
    {
      id: "undefined-compu-method",
      title: "Undefined COMPU_METHOD reference",
      description: "References undeclared conversion method MISSING_CM_999 (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: '\n  /begin MEASUREMENT FAULT_CM "" SBYTE MISSING_CM_999 0 0 -128 127 /end MEASUREMENT',
      },
    },
    {
      id: "inverted-phys-limits",
      title: "Inverted ASAP2 physical limits",
      description: "Specifies lower limit > upper limit on MEASUREMENT (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: '\n  /begin MEASUREMENT FAULT_RANGE "" FLOAT32_IEEE NO_COMPU_METHOD 0 0 100 -50 /end MEASUREMENT',
      },
    },
  ],

  kbl: [
    {
      id: "dangling-cavity-ref",
      title: "Dangling KBL cavity reference",
      description: "References a non-existent connector cavity ID in KBL harness XML (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <Connection id="FAULT_CONN" from="MISSING_CAVITY_A" to="MISSING_CAVITY_B" />\n',
      },
    },
    {
      id: "negative-wire-length",
      title: "Negative KBL wire length",
      description: "Assigns negative physical length to a harness wire (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <General_wire id="FAULT_WIRE" length="-10.0" />\n',
      },
    },
    {
      id: "unclosed-kbl-tag",
      title: "Malformed KBL XML element",
      description: "Injects an unclosed XML element in KBL document (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <Fault_unclosed_node>\n",
      },
    },
  ],

  "lin-ldf": [
    {
      id: "invalid-baudrate",
      title: "Out-of-range LIN baudrate",
      description: "Sets LIN_speed above 20 kbps specification limit (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nLIN_speed = 999.0 kbps;",
      },
    },
    {
      id: "undefined-slave-node",
      title: "Undefined LIN slave node",
      description: "Publishes a signal from undeclared slave node GhostSlave (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nSignals { FaultSig: 8, 0, GhostSlave, Master; }",
      },
    },
    {
      id: "ldf-syntax-error",
      title: "Malformed LDF block syntax",
      description: "Injects an unclosed LDF schedule block (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nSchedule_tables { BrokenTable {",
      },
    },
  ],

  vec: [
    {
      id: "dangling-vec-ref",
      title: "Dangling VEC component reference",
      description: "References a non-existent PartVersion ID in VEC XML (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <WireElementReference id="FAULT_VEC_REF" ref="NON_EXISTENT_PART" />\n',
      },
    },
    {
      id: "negative-cross-section",
      title: "Negative wire cross-section area",
      description: "Specifies negative crossSectionArea in VEC specification (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <WireSpecification id="FAULT_WIRE_SPEC" crossSectionArea="-0.5" />\n',
      },
    },
    {
      id: "unclosed-vec-tag",
      title: "Malformed VEC XML element",
      description: "Injects an unclosed XML element in VEC document (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <Fault_unclosed_vec>\n",
      },
    },
  ],

  wireviz: [
    {
      id: "unknown-connector-ref",
      title: "Undeclared WireViz connector in connections",
      description: "Connects to undeclared connector GHOST_J99 in WireViz YAML (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nconnections:\n  - - GHOST_J99: 1\n    - GHOST_J98: 1",
      },
    },
    {
      id: "negative-gauge",
      title: "Negative WireViz cable gauge",
      description: "Specifies negative wire gauge in WireViz YAML (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\ncables:\n  FAULT_W:\n    gauge: -2.5 mm2",
      },
    },
    {
      id: "wireviz-yaml-syntax",
      title: "Malformed WireViz YAML indentation",
      description: "Injects invalid YAML mapping syntax in WireViz file (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n  bad_yaml: [unclosed",
      },
    },
  ],
};
