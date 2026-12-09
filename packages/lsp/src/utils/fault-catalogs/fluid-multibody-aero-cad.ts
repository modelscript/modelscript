// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

export const FLUID_MULTIBODY_AERO_CAD_FAULTS: Record<string, readonly FaultDefinition[]> = {
  olga: [
    {
      id: "invalid-pipe-dimensions",
      title: "Negative flowline pipe diameter",
      description: "Pipe branch declares non-positive inner diameter (M7002)",
      category: "physics",
      code: "M7002",
      anchor: {
        position: "before",
        fallbackRegex: /^PIPE\b/m,
        snippet:
          'PIPE LABEL = "RISER_FAULT", LENGTH = 500.0, DIAMETER = -0.25, ROUGHNESS = 4.5e-5, XEND = 100.0, ELEVATION = 0.0\n',
      },
    },
    {
      id: "fully-closed-choke-hazard",
      title: "Fully closed topside choke valve",
      description: "Choke opening = 0.0 causes downstream deadhead blockage (M7005)",
      category: "physics",
      code: "M7005",
      anchor: {
        position: "before",
        fallbackRegex: /^VALVE\b/m,
        snippet: 'VALVE LABEL = "BLOCKED_CHOKE", FLOWPATH = "SEABED_FLOWLINE", OPENING = 0.0, CD = 0.84\n',
      },
    },
    {
      id: "missing-branch-ref",
      title: "Unbound flowpath missing boundary conditions",
      description: "Declares flowpath UNBOUND_FLOWPATH without inlet source or outlet pressure boundary (M7003)",
      category: "topology",
      code: "M7003",
      anchor: {
        position: "before",
        fallbackRegex: /^NODE\b/m,
        snippet: 'FLOWPATH NAME = "UNBOUND_FLOWPATH"\n',
      },
    },
    {
      id: "unterminated-string-option",
      title: "Unterminated OLGA keyword string",
      description: "Case directive contains an unclosed string literal (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "before",
        fallbackRegex: /^INTEGRATION\b|^OPTIONS\b/m,
        snippet: 'CASE AUTHOR = "UNTERMINATED_CASE_STR\n',
      },
    },
  ],

  lps: [
    {
      id: "maop-exceeded",
      title: "Supply pressure exceeds MAOP",
      description: "Inlet pressure 110bar exceeds pipeline MAOP 85bar (M8001)",
      category: "physics",
      code: "M8001",
      anchor: {
        position: "before",
        fallbackRegex: /^PIPE\s+Mainline_Seg1\b/m,
        snippet: "SUPPLY N_OverPress ELEVATION 100m PRESSURE 110bar MAOP 85bar\n",
      },
    },
    {
      id: "compressor-surge-hazard",
      title: "Compressor surge pressure ratio exceeded",
      description: "Compressor station pressure ratio 3.17 exceeds maximum allowable ratio 1.40 (M8002)",
      category: "physics",
      code: "M8002",
      anchor: {
        position: "before",
        fallbackRegex: /^PIPE\s+Mainline_Seg2\b/m,
        snippet:
          "JUNCTION N_SurgeSuc ELEVATION 100m PRESSURE 30bar MAOP 100bar\nJUNCTION N_SurgeDis ELEVATION 100m PRESSURE 95bar MAOP 100bar\nCOMPRESSOR CS_Surge FROM N_SurgeSuc TO N_SurgeDis POWER 10000000 RATIO 1.40 EFF 0.80 SETPOINT 95bar\n",
      },
    },
    {
      id: "unconnected-pipeline-node",
      title: "Isolated pipeline junction node",
      description: "Pipeline node N_Isolated_Fault has no connecting pipes or equipment (M8004)",
      category: "topology",
      code: "M8004",
      anchor: {
        position: "before",
        fallbackRegex: /^INTEGRATION\b/m,
        snippet: "JUNCTION N_Isolated_Fault ELEVATION 150m MAOP 85bar\n",
      },
    },
    {
      id: "malformed-pipe-directive",
      title: "Invalid zero/negative pipe dimensions",
      description: "Pipe declaration specifies zero length and negative diameter (M8001)",
      category: "physics",
      code: "M8001",
      anchor: {
        position: "after",
        snippet: "\nPIPE Broken_Pipe FROM N_Inlet TO N_CityGate LENGTH 0m DIAMETER -100mm MAOP 85bar",
      },
    },
  ],

  aspen: [
    {
      id: "unconnected-stream-port",
      title: "Unconnected flowsheet stream",
      description: "Flowsheet block references undeclared inlet stream MISSING_STREAM (M8101)",
      category: "topology",
      code: "M8101",
      anchor: {
        position: "before",
        fallbackRegex: /^BLOCK\s+B_MIX\b/m,
        snippet: "  BLOCK B_DANGLING IN=MISSING_STREAM OUT=ORPHAN_OUT\n",
      },
    },
    {
      id: "duplicate-block-id",
      title: "Duplicate unit operation block ID",
      description: "Redefines existing mixer block B_MIX in the same flowsheet (M8106)",
      category: "semantic",
      code: "M8106",
      anchor: {
        position: "before",
        fallbackRegex: /^\s*BLOCK\s+B_COL\s+IN=/m,
        snippet: "  BLOCK B_MIX   IN=CRUDE_FD MAKEUP_MEOH OUT=MIX_OUT_DUP\n",
      },
    },
    {
      id: "invalid-eos-parameter",
      title: "Negative flash pressure & sub-zero K",
      description: "Flash drum specifies negative absolute pressure and unphysical temperature (M8103)",
      category: "physics",
      code: "M8103",
      anchor: {
        position: "after",
        snippet: "\nBLOCK B_FAULT FLASH2\n  PARAM TEMP=-310.0 PRES=-0.50",
      },
    },
    {
      id: "malformed-param-assignment",
      title: "Incomplete PARAM value assignment",
      description: "Missing numeric value after PRES= in block specification (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nBLOCK B_BROKEN MIXER\n  PARAM PRES=",
      },
    },
  ],

  eclipse: [
    {
      id: "porosity-out-of-range",
      title: "Porosity exceeds unity bound",
      description: "Grid cell porosity PORO = 1.45 violates physical [0, 1] bounds (8703)",
      category: "physics",
      code: "8703",
      anchor: {
        position: "before",
        fallbackRegex: /^SOLUTION\b/m,
        snippet: "PORO\n  720*1.45 /\n",
      },
    },
    {
      id: "negative-permeability",
      title: "Negative directional permeability",
      description: "PERMX specifies negative permeability tensor values (8704)",
      category: "physics",
      code: "8704",
      anchor: {
        position: "before",
        fallbackRegex: /^SCHEDULE\b/m,
        snippet: "PERMX\n  720*-25.0 /\n",
      },
    },
    {
      id: "dangling-well-completion",
      title: "Completion on undeclared out-of-bounds cell",
      description: "COMPDAT references well 'GHOST-WELL' at (99, 99, 1) outside 12x12x5 grid bounds (M8706)",
      category: "topology",
      code: "8706",
      anchor: {
        position: "before",
        fallbackRegex: /^END\s*$/m,
        snippet: "COMPDAT\n  'GHOST-WELL' 99 99 1 12 'OPEN' 1 0.0 0.216 /\n/\n",
      },
    },
    {
      id: "unterminated-welspecs-record",
      title: "Negative well oil production target",
      description: "WCONPROD specifies invalid negative oil rate target -250.0 for 'PROD-1' (M8709)",
      category: "physics",
      code: "8709",
      anchor: {
        position: "before",
        fallbackRegex: /^END\s*$/m,
        snippet: "WCONPROD\n  'PROD-1' 'OPEN' 'ORAT' -250.0 0.0 0.0 1000.0 150.0 /\n/\n",
      },
    },
  ],

  las: [
    {
      id: "las-duplicate-curve",
      title: "Duplicate curve mnemonic GR",
      description: "Curve information section declares duplicate gamma-ray mnemonic (LAS1006)",
      category: "semantic",
      code: "LAS1006",
      anchor: {
        position: "before",
        fallbackRegex: /^~ASCII\b/m,
        snippet: "  GR  .GAPI                          : DUPLICATE GAMMA RAY\n",
      },
    },
    {
      id: "las-non-monotonic-index",
      title: "Non-monotonic depth index",
      description: "ASCII log sample reverses depth from 2402.0m back to 2398.0m (LAS1007)",
      category: "physics",
      code: "LAS1007",
      anchor: {
        position: "after",
        snippet: "\n  2398.0   51.0   2.40   19.2",
      },
    },
    {
      id: "las-column-count-mismatch",
      title: "ASCII row column count mismatch",
      description: "Data row provides 3 columns instead of 4 declared curves (LAS1004)",
      category: "syntax",
      code: "LAS1004",
      anchor: {
        position: "after",
        snippet: "\n  2402.5   44.1   2.31",
      },
    },
    {
      id: "las-invalid-numeric-value",
      title: "Non-numeric sample token",
      description: "ASCII curve entry contains non-numeric token BAD_VAL (LAS1005)",
      category: "type",
      code: "LAS1005",
      anchor: {
        position: "after",
        snippet: "\n  2403.0   BAD_VAL   2.29   14.8",
      },
    },
  ],

  epanet: [
    {
      id: "disconnected-pipe",
      title: "Disconnected pipe to missing nodes",
      description: "Pipe references nonexistent junctions MISSING_J1 / J2_NONE (M8108)",
      category: "topology",
      code: "M8108",
      anchor: {
        cstNodeTypes: ["end_section"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\[END\]/im,
        snippet: "[PIPES]\nP_FAULT  MISSING_J1  J2_NONE  1000  300  100  0  OPEN\n",
      },
    },
    {
      id: "negative-diameter",
      title: "Non-positive pipe diameter",
      description: "Conduit diameter must be strictly positive (M8109)",
      category: "physics",
      code: "M8109",
      anchor: {
        cstNodeTypes: ["end_section"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\[END\]/im,
        snippet: "[PIPES]\nP_NEG_D  J_North  J_South  420.0  -150.0  120.0  0  OPEN\n",
      },
    },
    {
      id: "zero-length-pipe",
      title: "Zero-length hydraulic pipe",
      description: "Pipe length must be positive for headloss calculation (M8110)",
      category: "physics",
      code: "M8110",
      anchor: {
        cstNodeTypes: ["end_section"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\[END\]/im,
        snippet: "[PIPES]\nP_ZERO_L  J_South  J_East  0.0  200.0  120.0  0  OPEN\n",
      },
    },
  ],

  swmm: [
    {
      id: "negative-conduit-length",
      title: "Negative conduit length",
      description: "SWMM conduit length must be strictly positive (M8110)",
      category: "physics",
      code: "M8110",
      anchor: {
        position: "after",
        snippet: "\n[CONDUITS]\nC_FAULT  N1  N2  -25.0  0.013  0  0  0  0",
      },
    },
    {
      id: "dangling-conduit-nodes",
      title: "Conduit referencing missing nodes",
      description: "Conduit connects undeclared junction identifiers (M8108)",
      category: "topology",
      code: "M8108",
      anchor: {
        position: "after",
        snippet: "\n[CONDUITS]\nC_DANGLING  NO_NODE_A  NO_NODE_B  120.0  0.013  0  0  0  0",
      },
    },
    {
      id: "negative-roughness",
      title: "Negative Manning roughness",
      description: "Manning n coefficient cannot be negative (M8109)",
      category: "physics",
      code: "M8109",
      anchor: {
        position: "after",
        snippet: "\n[CONDUITS]\nC_ROUGH  N1  N2  100.0  -0.015  0  0  0  0",
      },
    },
  ],

  relap5: [
    {
      id: "dangling-volume-connection",
      title: "Junction connects missing volume",
      description: "Single junction references undeclared hydrodynamic volume 999000000 (8601)",
      category: "topology",
      code: "8601",
      anchor: {
        position: "before",
        fallbackRegex: /^\* Point Reactor Kinetics/m,
        snippet: "1400000 fault-junc sngljun\n1400101 999000000 100010000 0.42 0.0 0.0 00000\n",
      },
    },
    {
      id: "negative-pressure-state",
      title: "Negative hydrodynamic pressure state",
      description: "Pipe thermodynamic initialization specifies negative pressure -1.5e6 Pa (8610)",
      category: "physics",
      code: "8610",
      anchor: {
        position: "before",
        fallbackRegex: /^\* Point Reactor Kinetics/m,
        snippet: "1450000 bad-pipe pipe\n1450501 -1.5e6 580.0 0.0\n",
      },
    },
    {
      id: "negative-prompt-neutron-lifetime",
      title: "Negative prompt neutron lifetime",
      description: "Point kinetics card specifies negative prompt generation time (8606)",
      category: "physics",
      code: "8606",
      anchor: {
        position: "after",
        snippet: "\n6000000 point -2.5e-5 0.0065 3411.0e6",
      },
    },
    {
      id: "malformed-card-number",
      title: "Malformed RELAP5 card tokens",
      description: "Card record contains invalid syntax tokens triggering parser error (M8600)",
      category: "syntax",
      code: "M8600",
      anchor: {
        position: "after",
        snippet: "\n1460000 broken-pump ((@",
      },
    },
  ],

  energyplus: [
    {
      id: "negative-zone-ceiling",
      title: "Negative material thickness",
      description: "Material FaultInsulation declares non-positive thickness -0.15 m (M7908)",
      category: "physics",
      code: "M7908",
      anchor: {
        position: "before",
        fallbackRegex: /^HVACTemplate:Zone:IdealLoadsAirSystem,/m,
        snippet: "Material,\n  FaultInsulation,\n  Rough,\n  -0.15,\n  0.04,\n  32.0,\n  835.0;\n\n",
      },
    },
    {
      id: "duplicate-zone-name",
      title: "Duplicate thermal zone identifier",
      description: "Redefines SouthPerimeterZone in the same IDF model (M7902)",
      category: "semantic",
      code: "M7902",
      anchor: {
        position: "before",
        fallbackRegex: /^ZoneHVAC:IdealLoadsAirSystem,/m,
        snippet: "Zone,\n  SouthPerimeterZone,\n  0.0,\n  10.0, 0.0, 0.0,\n  1, 1, 3.6, 120.0;\n\n",
      },
    },
    {
      id: "unresolved-schedule-ref",
      title: "Missing HVAC availability schedule",
      description: "IdealLoadsAirSystem references undeclared schedule MissingScheduleName (M7903)",
      category: "semantic",
      code: "M7903",
      anchor: {
        position: "after",
        snippet:
          "\n\nZoneHVAC:IdealLoadsAirSystem,\n  BrokenZoneAir,\n  MissingScheduleName,\n  CoreSupplyInlet,\n  CoreExhaustOutlet,\n  45.0,\n  12.0;",
      },
    },
    {
      id: "missing-idf-semicolon",
      title: "Negative no-mass thermal resistance",
      description: "Material:NoMass declares non-positive thermal resistance -1.5 m2-K/W (M7903)",
      category: "physics",
      code: "M7903",
      anchor: {
        position: "after",
        snippet: "\n\nMaterial:NoMass,\n  FaultZeroThermalRes,\n  Rough,\n  -1.5;",
      },
    },
  ],

  "hec-ras": [
    {
      id: "hecras-station-inversion",
      title: "Non-monotonic cross-section stations",
      description: "Station-elevation profile decreases from 50 to 25 (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "before",
        fallbackRegex: /^Type RM CEM CS= 1 ,750/m,
        snippet:
          "Type RM CEM CS= 1 ,850     ,        ,\nDESCRIPTION=Inverted Station Cross Section\nStation Elevation Data= 3\n50, 105  25, 95  100, 105\nBank Sta=25,75\n\n",
      },
    },
    {
      id: "hecras-manning-out-of-bounds",
      title: "Negative Manning n roughness",
      description: "Left overbank Manning roughness coefficient is negative (-0.045) (3002)",
      category: "physics",
      code: "3002",
      anchor: {
        position: "after",
        snippet: "\nCross Section Reach Lengths and Manning Values=\n250, 250, 250, 3, -0.045, 0.035, 0.045, 0, 0",
      },
    },
    {
      id: "hecras-disconnected-reach",
      title: "Disconnected tributary river reach",
      description: "Adds an isolated reach with fewer than two cross sections (4001)",
      category: "topology",
      code: "4001",
      anchor: {
        position: "after",
        snippet:
          "\nRiver Reach=MissingTributary,OrphanReach\nReach XY=2\n0, 0\n100, 100\nType RM CEM CS= 1 ,500     ,        ,\nDESCRIPTION=Isolated Reach Cross Section\nStation Elevation Data= 3\n0, 105  50, 95  100, 105\nCross Section Reach Lengths and Manning Values=\n100, 100, 100, 3, 0.035, 0.035, 0.035, 0, 0\nBank Sta=20,80",
      },
    },
    {
      id: "hecras-parse-error",
      title: "Cross-section bank station out of bounds",
      description: "Bank station -20.0 falls outside cross-section station bounds [0, 100] (3003)",
      category: "topology",
      code: "3003",
      anchor: {
        position: "before",
        fallbackRegex: /^Type RM CEM CS= 1 ,750/m,
        snippet:
          "Type RM CEM CS= 1 ,800     ,        ,\nDESCRIPTION=Out of Bounds Bank Station\nStation Elevation Data= 3\n0, 105  50, 95  100, 105\nCross Section Reach Lengths and Manning Values=\n250, 250, 250, 3, 0.035, 0.035, 0.045, 0, 0\nBank Sta=-20,150\n\n",
      },
    },
  ],

  tough: [
    {
      id: "tough-invalid-porosity",
      title: "Rock porosity exceeds 1.0",
      description: "ROCKS block specifies porosity 1.35 outside [0, 1] bounds (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "before",
        fallbackRegex: /^ELEME\b/m,
        snippet: "FAULT    2700.0      1.35 5.0E-14 5.0E-14 1.0E-14       2.8    1050.0\n",
      },
    },
    {
      id: "tough-rock-not-found",
      title: "Element references missing rock domain",
      description: "ELEME entry assigns undefined rock type NORCK (2001)",
      category: "semantic",
      code: "2001",
      anchor: {
        position: "before",
        fallbackRegex: /^CONNE\b/m,
        snippet: "A1  3NORCK 1.0E+05\n",
      },
    },
    {
      id: "tough-dangling-connection",
      title: "Connection to nonexistent cell",
      description: "CONNE links cell A1  1 to undeclared cell Z9 99 (4001)",
      category: "topology",
      code: "4001",
      anchor: {
        position: "before",
        fallbackRegex: /^GENER\b/m,
        snippet: "A1  1Z9 99 50.0 50.0 1.0E+03       0.0\n",
      },
    },
    {
      id: "tough-negative-temperature",
      title: "Negative reservoir temperature in INCON",
      description: "Initial condition assigns unphysical -45.0 C reservoir temperature (5001)",
      category: "physics",
      code: "5001",
      anchor: {
        position: "before",
        fallbackRegex: /^ENDCY\b/m,
        snippet: "A1  2        1.2E+07      -45.0\n",
      },
    },
  ],

  modflow: [
    {
      id: "modflow-invalid-conductivity",
      title: "Negative hydraulic conductivity",
      description: "NPF6 hydraulic conductivity K must be strictly positive (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "before",
        fallbackRegex: /^END NPF6\b/m,
        snippet: "  K -12.5\n",
      },
    },
    {
      id: "modflow-cell-out-of-bounds",
      title: "Well cell index out of grid bounds",
      description: "WEL6 cell (1, 99, 99) exceeds 3x3 DIS6 grid dimensions (2001)",
      category: "topology",
      code: "2001",
      anchor: {
        position: "before",
        fallbackRegex: /^END WEL6\b/m,
        snippet: "  1 99 99 -250.0\n",
      },
    },
    {
      id: "modflow-river-stage-below-bottom",
      title: "River stage below riverbed bottom",
      description: "RIV6 stage 35.0m falls below riverbed elevation 42.0m (4001)",
      category: "physics",
      code: "4001",
      anchor: {
        position: "before",
        fallbackRegex: /^END RIV6\b/m,
        snippet: "  1 1 2 35.0 250.0 42.0\n",
      },
    },
    {
      id: "modflow-parse-error",
      title: "Negative aquifer specific storage",
      description: "NPF6 specific storage SS = -1.0e-5 violates non-negativity (3002)",
      category: "physics",
      code: "3002",
      anchor: {
        position: "before",
        fallbackRegex: /^END NPF6\b/m,
        snippet: "  SS -1.0e-5\n",
      },
    },
  ],

  landgem: [
    {
      id: "landgem-invalid-kinetic-parameter",
      title: "Negative methane generation constants",
      description: "L0 and decay rate K cannot be negative (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "before",
        fallbackRegex: /^WASTE_ACCEPTANCE\b/m,
        snippet: "  L0 -50.0\n  K -0.02\n",
      },
    },
    {
      id: "landgem-invalid-year-range",
      title: "Closure year precedes open year",
      description: "Landfill CLOSE 2005 precedes OPEN 2010 (4001)",
      category: "semantic",
      code: "4001",
      anchor: {
        position: "before",
        fallbackRegex: /^WASTE_ACCEPTANCE\b/m,
        snippet: "  CLOSE 2005\n\n",
      },
    },
    {
      id: "landgem-negative-waste-mass",
      title: "Negative annual waste acceptance",
      description: "Waste tonnage for 2015 cannot be negative (-42000 Mg) (4002)",
      category: "physics",
      code: "4002",
      anchor: {
        position: "after",
        snippet: "\n  2015 -42000",
      },
    },
    {
      id: "landgem-parse-error",
      title: "Unterminated SITE name literal",
      description: "Missing closing quote in SITE declaration (1001)",
      category: "syntax",
      code: "1001",
      anchor: {
        position: "after",
        snippet: '\nSITE "BrokenFacility',
      },
    },
  ],

  "hec-hms": [
    {
      id: "dangling-downstream-reach",
      title: "Reach routes to missing element",
      description: "OrphanReach specifies nonexistent downstream node MissingSink (H2002)",
      category: "topology",
      code: "H2002",
      anchor: {
        position: "before",
        fallbackRegex: /^Subbasin:/m,
        snippet: "Reach: OrphanReach\n     Downstream: MissingSink\nEnd:\n\n",
      },
    },
    {
      id: "negative-subbasin-area",
      title: "Negative drainage area & CN > 100",
      description: "Subbasin specifies negative area -12.5 km2 and Curve Number 125.0 (H3001)",
      category: "physics",
      code: "H3001",
      anchor: {
        position: "after",
        snippet: "\n\nSubbasin: FaultSubbasin\n     Area: -12.5\n     Curve Number: 125.0\nEnd:",
      },
    },
    {
      id: "negative-lag-time",
      title: "Out-of-bounds Muskingum routing parameters",
      description: "Reach routing specifies unstable Muskingum X = 0.75 and negative K = -2.0 hr (HMS3002)",
      category: "physics",
      code: "HMS3002",
      anchor: {
        position: "after",
        snippet:
          "\n\nReach: FaultRoutingReach\n     Downstream: NorthCreek\nEnd:\n\nReach-Route: FaultRoutingReach\n     Muskingum K: -2.0\n     Muskingum X: 0.75\nEnd:",
      },
    },
    {
      id: "unclosed-subbasin-block",
      title: "Drainage network topological cycle",
      description: "Two reaches reference each other creating a cyclic drainage loop (HMS2002)",
      category: "topology",
      code: "HMS2002",
      anchor: {
        position: "after",
        snippet:
          "\n\nReach: CycleReachA\n     Downstream: CycleReachB\nEnd:\n\nReach: CycleReachB\n     Downstream: CycleReachA\nEnd:",
      },
    },
  ],

  waterml: [
    {
      id: "negative-discharge-value",
      title: "Negative streamflow discharge value",
      description: "MeasurementTVP reports negative river discharge -18.4 (WML1003)",
      category: "physics",
      code: "WML1003",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/wml2:MeasurementTimeseries>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/wml2:MeasurementTimeseries>/,
        snippet:
          "      <wml2:point><wml2:MeasurementTVP><wml2:time>2026-11-01T01:00:00Z</wml2:time><wml2:value>-18.4</wml2:value></wml2:MeasurementTVP></wml2:point>\n",
      },
    },
    {
      id: "non-monotonic-timestamp",
      title: "Non-monotonic observation timestamp",
      description: "Observation time steps backward to 2026-10-31T23:00:00Z (WML1002)",
      category: "physics",
      code: "WML1002",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/wml2:MeasurementTimeseries>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/wml2:MeasurementTimeseries>/,
        snippet:
          "      <wml2:point><wml2:MeasurementTVP><wml2:time>2026-10-31T23:00:00Z</wml2:time><wml2:value>130.0</wml2:value></wml2:MeasurementTVP></wml2:point>\n",
      },
    },
    {
      id: "missing-series-id",
      title: "Blank OM_Observation gml:id",
      description: "Observation time series has whitespace-only gml:id identifier (WML1002)",
      category: "semantic",
      code: "WML1002",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/wml2:Collection>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/wml2:Collection>/,
        snippet:
          '  <wml2:observationMember><om:OM_Observation gml:id="   "><om:observedProperty xlink:title="Streamflow Discharge"/><om:result><wml2:MeasurementTimeseries gml:id="ts_missing_id"><wml2:point><wml2:MeasurementTVP><wml2:time>2026-11-01T02:00:00Z</wml2:time><wml2:value>95.0</wml2:value></wml2:MeasurementTVP></wml2:point></wml2:MeasurementTimeseries></om:result></om:OM_Observation></wml2:observationMember>\n',
      },
    },
    {
      id: "unclosed-waterml-tag",
      title: "Unclosed WaterML observationMember",
      description: "Nested MeasurementTimeseries lacks closing tag (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/wml2:Collection>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/wml2:Collection>/,
        snippet: '  <wml2:observationMember><wml2:MeasurementTimeseries gml:id="ts_broken">\n',
      },
    },
  ],

  asm: [
    {
      id: "negative-growth-rate-param",
      title: "Zero bioreactor tank volume",
      description: "Bioreactor FAULT_ZERO_VOL specifies non-positive volume 0.0 m3 (ASM2001)",
      category: "physics",
      code: "ASM2001",
      anchor: {
        position: "before",
        fallbackRegex: /^\s*bioreactor\b/m,
        snippet: "  bioreactor FAULT_ZERO_VOL {\n    type: Anoxic;\n    volume: 0.0 m3;\n    kla: 0.0;\n  }\n\n",
      },
    },
    {
      id: "negative-substrate-state",
      title: "Negative initial influent concentration",
      description: "Influent nitrate state S_NO_FAULT initialized to negative concentration -5.2 g/m3 (ASM3001)",
      category: "physics",
      code: "ASM3001",
      anchor: {
        position: "after",
        fallbackRegex: /\bS_ALK:\s*[\d.]+;/,
        snippet: "\n    S_NO_FAULT: -5.2;",
      },
    },
    {
      id: "undeclared-species-stoich",
      title: "Aerobic bioreactor without aeration",
      description: "Aerobic bioreactor FAULT_AERATION specifies kla = 0.0 and do_target = 0.0 (ASM2002)",
      category: "physics",
      code: "ASM2002",
      anchor: {
        position: "before",
        fallbackRegex: /^\s*clarifier\b/m,
        snippet:
          "  bioreactor FAULT_AERATION {\n    type: Aerobic;\n    volume: 850.0 m3;\n    kla: 0.0;\n    do_target: 0.0;\n  }\n\n",
      },
    },
    {
      id: "malformed-process-rate",
      title: "Zero clarifier surface area & depth",
      description: "Secondary clarifier FAULT_CLARIFIER declares non-positive area and depth (ASM4001)",
      category: "physics",
      code: "ASM4001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\}\s*$/,
        snippet: "\n\n  clarifier FAULT_CLARIFIER {\n    area: 0.0 m2;\n    depth: 0.0 m;\n    layers: 10;\n  }",
      },
    },
  ],

  adams: [
    {
      id: "dangling-marker-reference",
      title: "Joint references missing marker",
      description: "Revolute joint J=999 refers to an undeclared MARKER/999 (M7303)",
      category: "topology",
      code: "M7303",
      anchor: {
        position: "before",
        fallbackRegex: /^END\s*$/m,
        snippet: "JOINT/99, REVOLUTE, I = 10, J = 999\n",
      },
    },
    {
      id: "massless-part-floating",
      title: "Zero-mass floating rigid part",
      description: "Non-ground PART/9 declares zero mass and zero inertia tensor (M7305)",
      category: "physics",
      code: "M7305",
      anchor: {
        position: "before",
        fallbackRegex: /^END\s*$/m,
        snippet: "PART/9, MASS = 0.0, CM = 90, IP = 0.0, 0.0, 0.0\n",
      },
    },
    {
      id: "coincident-joint-markers",
      title: "Joint connects marker to itself",
      description: "Revolute joint binds I and J to the same MARKER/20 (M7307)",
      category: "topology",
      code: "M7307",
      anchor: {
        position: "before",
        fallbackRegex: /^END\s*$/m,
        snippet: "JOINT/98, REVOLUTE, I = 20, J = 20\n",
      },
    },
    {
      id: "malformed-part-card",
      title: "Incomplete ADAMS/Solver PART card",
      description: "PART/10 statement omits numeric value after MASS = (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "before",
        fallbackRegex: /^END\s*$/m,
        snippet: "PART/10, MASS =\n",
      },
    },
  ],

  simpack: [
    {
      id: "invalid-body-mass",
      title: "Negative rigid body mass",
      description: "BODY fault_arm declares non-positive mass -12.0 kg (K7001)",
      category: "physics",
      code: "K7001",
      anchor: {
        position: "before",
        fallbackRegex: /^MARKER\b/m,
        snippet: "BODY fault_arm Fault_Arm -12.0 0.1 0.1 0.1\n",
      },
    },
    {
      id: "dangling-body-reference",
      title: "Marker references missing body",
      description: "MARKER m_orphan attaches to undeclared body missing_body_ref (K7002)",
      category: "topology",
      code: "K7002",
      anchor: {
        position: "before",
        fallbackRegex: /^JOINT\b/m,
        snippet: "MARKER m_orphan missing_body_ref 0.0 0.0 0.0\n",
      },
    },
    {
      id: "unknown-from-marker",
      title: "Joint references unknown from-marker",
      description: "JOINT j_fault originates from undeclared marker m_missing_from (K7003)",
      category: "topology",
      code: "K7003",
      anchor: {
        position: "after",
        snippet: "\nJOINT j_fault revolute m_missing_from m_upright",
      },
    },
    {
      id: "negative-bushing-stiffness",
      title: "Negative coilover spring stiffness",
      description: "FORCE element specifies negative axial stiffness -5000.0 N/m (K7008)",
      category: "physics",
      code: "K7008",
      anchor: {
        position: "after",
        snippet: "\nFORCE fault_spring m_chassis m_upright 0 0 -5000.0 0 0 100.0",
      },
    },
  ],

  gensys: [
    {
      id: "invalid-body-mass",
      title: "Negative bogie body mass",
      description: "Rail vehicle body m_fault_bogie specifies negative mass -500.0 kg (G1001)",
      category: "physics",
      code: "G1001",
      anchor: {
        position: "before",
        fallbackRegex: /^bogie\b/m,
        snippet: "body m_fault_bogie -500.0 1200.0 2400.0 3200.0 0.0 0.0 -0.5\n",
      },
    },
    {
      id: "dangling-body1-reference",
      title: "Spring references missing body",
      description: "Secondary suspension spring connects to undeclared m_nonexistent (G1003)",
      category: "topology",
      code: "G1003",
      anchor: {
        position: "before",
        fallbackRegex: /^track\b/m,
        snippet: "spring k_fault m_nonexistent m_bogie1 0.35e6 0.35e6 0.35e6 10.0e3 10.0e3 10.0e3\n",
      },
    },
    {
      id: "invalid-track-gauge",
      title: "Negative track gauge width",
      description: "Track definition specifies non-positive rail gauge -1.435 m (G1005)",
      category: "physics",
      code: "G1005",
      anchor: {
        position: "before",
        fallbackRegex: /^run\b/m,
        snippet: "track bad_gauge_track -1.435\n",
      },
    },
    {
      id: "malformed-run-card",
      title: "High equivalent conicity hunting risk",
      description: "Wheelset m_axle_hunt specifies equivalent conicity 0.65 exceeding stability threshold (G1008)",
      category: "physics",
      code: "G1008",
      anchor: {
        position: "before",
        fallbackRegex: /^bogie\b/m,
        snippet: "wheelset m_axle_hunt 1450.0 820.0 140.0 820.0 1.435 0.46 0.65\n",
      },
    },
  ],

  gtsuite: [
    {
      id: "compression-ratio-invalid",
      title: "Sub-unity cylinder compression ratio",
      description: "Cylinder Cyl_Fault declares unrealistic compression ratio cr = 2.5 (M9005)",
      category: "physics",
      code: "M9005",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENTS:\nCyl_Fault = cylinder(bore=0.0825, stroke=0.088, cr=2.5)",
      },
    },
    {
      id: "compressor-surge-hazard",
      title: "Turbocharger compressor surge operating point",
      description: "Compressor Comp_Surge operates in aerodynamic surge region PR = 3.5, mdot = 0.01 kg/s (M9002)",
      category: "physics",
      code: "M9002",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENTS:\nComp_Surge = turbo_compressor(pr=3.5, mass_flow=0.01, eff=0.72)",
      },
    },
    {
      id: "unconnected-plenum-node",
      title: "Unconnected plenum component",
      description: "Plenum_Orphan has no connected flow paths or boundary conditions (M9006)",
      category: "topology",
      code: "M9006",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENTS:\nPlenum_Orphan = plenum(vol=0.005)",
      },
    },
    {
      id: "unclosed-object-block",
      title: "Negative pipe diameter dimension",
      description: "Pipe Pipe_NegDim declares non-positive diameter -0.05 m (M9013)",
      category: "physics",
      code: "M9013",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENTS:\nPipe_NegDim = pipe(d=-0.05, l=0.35)",
      },
    },
  ],

  sima: [
    {
      id: "negative-metacentric-height",
      title: "Negative transverse metacentric height",
      description: "Floating body V_Fault specifies negative transverse GM = -2.5 m (7001)",
      category: "physics",
      code: "7001",
      anchor: {
        position: "after",
        snippet: "\nBODY V_Fault UnstableFloater 1.42e7 13850 0 0 -5 30 30 35 -2.5 5.0",
      },
    },
    {
      id: "line-length-underflow",
      title: "Mooring line shorter than water depth",
      description: "Line L_Short total length 120m is less than 200m water depth (7002)",
      category: "physics",
      code: "7002",
      anchor: {
        position: "after",
        snippet: "\nLINE L_Short catenary FL1 -400 0 -200\nSEGM chain 120",
      },
    },
    {
      id: "duplicate-line-identifier",
      title: "Duplicate mooring line identifier",
      description: "Redefines line identifier L_Dup in the same slender system (7009)",
      category: "semantic",
      code: "7009",
      anchor: {
        position: "after",
        snippet:
          "\nLINE L_Dup catenary FL1 -400 0 -200\nSEGM chain 300\nLINE L_Dup catenary FL1 -400 0 -200\nSEGM chain 300",
      },
    },
    {
      id: "unclosed-mooring-block",
      title: "Taut mooring slack compression hazard",
      description: "Taut mooring line L_TautSlack has zero pretension under severe sea state (7010)",
      category: "physics",
      code: "7010",
      anchor: {
        position: "after",
        snippet: "\nLINE L_TautSlack taut FL1 -400 0 -200\nSEGM wire 300",
      },
    },
  ],

  urdf: [
    {
      id: "inertia-triangle-violation",
      title: "Rigid-body inertia triangle inequality violation",
      description: "Link principal moments (0.01 + 0.01 < 0.09) violate Ixx + Iyy >= Izz (M7510)",
      category: "physics",
      code: "M7510",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/robot>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/robot>/,
        snippet:
          '  <link name="fault_inertia_link">\n    <inertial>\n      <mass value="2.0" />\n      <inertia ixx="0.01" ixy="0" ixz="0" iyy="0.01" iyz="0" izz="0.09" />\n    </inertial>\n  </link>\n  <joint name="j_fault_inertia" type="fixed">\n    <parent link="torso" />\n    <child link="fault_inertia_link" />\n  </joint>\n',
      },
    },
    {
      id: "inverted-joint-limits",
      title: "Inverted joint limits (lower > upper)",
      description: "Revolute joint lower limit exceeds upper limit (M7504)",
      category: "physics",
      code: "M7504",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/robot>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/robot>/,
        snippet:
          '  <link name="fault_limits_link">\n    <inertial>\n      <mass value="0.1" />\n      <inertia ixx="0.001" ixy="0" ixz="0" iyy="0.001" iyz="0" izz="0.001" />\n    </inertial>\n  </link>\n  <joint name="j_fault_limits" type="revolute">\n    <parent link="torso" />\n    <child link="fault_limits_link" />\n    <axis xyz="0 0 1" />\n    <limit lower="2.5" upper="-2.5" effort="100" velocity="2.0" />\n  </joint>\n',
      },
    },
    {
      id: "kinematic-self-loop",
      title: "Closed kinematic loop cycle",
      description: "Joint connects left_thigh back to itself forming a kinematic cycle (M7502)",
      category: "topology",
      code: "M7502",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/robot>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/robot>/,
        snippet:
          '  <joint name="j_fault_loop" type="fixed">\n    <parent link="left_thigh" />\n    <child link="left_thigh" />\n  </joint>\n',
      },
    },
    {
      id: "zero-norm-axis",
      title: "Zero-norm joint rotation axis",
      description: "Revolute joint specifies degenerate zero axis vector (0, 0, 0) (M7507)",
      category: "physics",
      code: "M7507",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/robot>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/robot>/,
        snippet:
          '  <link name="fault_axis_link">\n    <inertial>\n      <mass value="0.1" />\n      <inertia ixx="0.001" ixy="0" ixz="0" iyy="0.001" iyz="0" izz="0.001" />\n    </inertial>\n  </link>\n  <joint name="j_fault_axis" type="revolute">\n    <parent link="left_thigh" />\n    <child link="fault_axis_link" />\n    <axis xyz="0 0 0" />\n    <limit lower="-1.0" upper="1.0" effort="40" velocity="2.0" />\n  </joint>\n',
      },
    },
  ],

  opendrive: [
    {
      id: "duplicate-road-id",
      title: "Duplicate OpenDRIVE road ID",
      description: 'Defines second road element reusing id="1" (M7807)',
      category: "semantic",
      code: "M7807",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/OpenDRIVE>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/OpenDRIVE>/,
        snippet:
          '  <road name="DuplicateRoad" length="100.0" id="1" junction="-1"><planView><geometry s="0.0" x="0.0" y="0.0" hdg="0.0" length="100.0"><line /></geometry></planView><lanes><laneSection s="0.0"><center><lane id="0" type="none" level="false" /></center></laneSection></lanes></road>\n',
      },
    },
    {
      id: "negative-lane-width",
      title: "Negative driving lane width",
      description: "Lane width polynomial coefficient a = -2.5 yields negative width (M7806)",
      category: "physics",
      code: "M7806",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/right>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/right>/,
        snippet:
          '          <lane id="-3" type="driving" level="false"><width sOffset="0.0" a="-2.5" b="0.0" c="0.0" d="0.0" /></lane>\n',
      },
    },
    {
      id: "clothoid-curvature-divergence",
      title: "Zero-length singular clothoid spiral",
      description: "Spiral geometry transitions to curvature 999.0 over zero length (M7803)",
      category: "physics",
      code: "M7803",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/planView>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/planView>/,
        snippet:
          '      <geometry s="380.0" x="370.0" y="25.0" hdg="0.5" length="0.0"><spiral curvStart="0.0" curvEnd="999.0" /></geometry>\n',
      },
    },
    {
      id: "unclosed-opendrive-tag",
      title: "Unclosed OpenDRIVE road tag",
      description: "Road element lacks closing </road> tag (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/OpenDRIVE>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/OpenDRIVE>/,
        snippet: '  <road name="BrokenRoad" id="99">\n',
      },
    },
  ],

  openscenario: [
    {
      id: "dangling-entity-reference",
      title: "Private action references missing entity",
      description: "Storyboard action targets undeclared entityRef GhostVehicle (8501)",
      category: "semantic",
      code: "8501",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/Actions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Actions>/,
        snippet:
          '        <Private entityRef="GhostVehicle"><PrivateAction><LongitudinalAction><SpeedAction><SpeedActionTarget><AbsoluteTargetSpeed value="25.0" /></SpeedActionTarget></SpeedAction></LongitudinalAction></PrivateAction></Private>\n',
      },
    },
    {
      id: "negative-speed-target",
      title: "Negative absolute target speed",
      description: "SpeedAction commands unphysical negative speed -45.0 m/s (8506)",
      category: "physics",
      code: "8506",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/Actions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Actions>/,
        snippet:
          '        <Private entityRef="Challenger"><PrivateAction><LongitudinalAction><SpeedAction><SpeedActionTarget><AbsoluteTargetSpeed value="-45.0" /></SpeedActionTarget></SpeedAction></LongitudinalAction></PrivateAction></Private>\n',
      },
    },
    {
      id: "duplicate-scenario-object",
      title: "Empty storyboard maneuver group",
      description: "ManeuverGroup EmptyManeuverGroup declares no actors or maneuvers (M8509)",
      category: "semantic",
      code: "M8509",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/Storyboard>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Storyboard>/,
        snippet:
          '    <Story name="FaultStory"><Act name="FaultAct"><ManeuverGroup name="EmptyManeuverGroup" maximumExecutionCount="1"><Actors selectTriggeringEntities="false" /></ManeuverGroup></Act></Story>\n',
      },
    },
    {
      id: "unclosed-osc-tag",
      title: "Out-of-bounds world waypoint coordinate",
      description: "Init TeleportAction places Ego at unreachable world x = 999999.0 m (M8511)",
      category: "physics",
      code: "M8511",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/Actions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Actions>/,
        snippet:
          '        <Private entityRef="Ego"><PrivateAction><TeleportAction><Position><WorldPosition x="999999.0" y="0.0" z="0.0" /></Position></TeleportAction></PrivateAction></Private>\n',
      },
    },
  ],

  autosar: [
    {
      id: "duplicate-short-name",
      title: "Duplicate AUTOSAR SHORT-NAME",
      description: "Redefines TorqueVectoringSwc inside ChassisControl package (M7404)",
      category: "semantic",
      code: "M7404",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ELEMENTS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ELEMENTS>/,
        snippet:
          "        <APPLICATION-SW-COMPONENT-TYPE><SHORT-NAME>TorqueVectoringSwc</SHORT-NAME></APPLICATION-SW-COMPONENT-TYPE>\n",
      },
    },
    {
      id: "unconnected-mandatory-port",
      title: "Unconnected mandatory R-PORT",
      description: "DanglingSwc exposes R-PORT MissingSignalIn with no connector (M7401)",
      category: "topology",
      code: "M7401",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ELEMENTS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ELEMENTS>/,
        snippet:
          "        <APPLICATION-SW-COMPONENT-TYPE><SHORT-NAME>DanglingSwc</SHORT-NAME><PORTS><R-PORT-PROTOTYPE><SHORT-NAME>MissingSignalIn</SHORT-NAME></R-PORT-PROTOTYPE></PORTS></APPLICATION-SW-COMPONENT-TYPE>\n",
      },
    },
    {
      id: "wcet-budget-overflow",
      title: "Negative runnable minimum start interval",
      description: "Runnable entity violates positive timing constraint bounds (M7405)",
      category: "physics",
      code: "M7405",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ELEMENTS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ELEMENTS>/,
        snippet:
          "        <APPLICATION-SW-COMPONENT-TYPE><SHORT-NAME>OverrunSwc</SHORT-NAME><INTERNAL-BEHAVIORS><SWC-INTERNAL-BEHAVIOR><SHORT-NAME>OverrunBehavior</SHORT-NAME><RUNNABLES><RUNNABLE-ENTITY><SHORT-NAME>RunOverbudget</SHORT-NAME><MINIMUM-START-INTERVAL>-1.0</MINIMUM-START-INTERVAL></RUNNABLE-ENTITY></RUNNABLES></SWC-INTERNAL-BEHAVIOR></INTERNAL-BEHAVIORS></APPLICATION-SW-COMPONENT-TYPE>\n",
      },
    },
    {
      id: "unclosed-arxml-tag",
      title: "Unclosed AR-PACKAGE XML tag",
      description: "AR-PACKAGE element omits closing tag before </AUTOSAR> (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/AUTOSAR>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/AUTOSAR>/,
        snippet: "  <AR-PACKAGE><SHORT-NAME>BrokenPkg</SHORT-NAME>\n",
      },
    },
  ],

  gtfs: [
    {
      id: "gtfs-stop-not-found",
      title: "Stop time references missing stop_id",
      description: "STOP_TIMES row targets undeclared STOP_MISSING (2001)",
      category: "topology",
      code: "2001",
      anchor: {
        position: "after",
        snippet: "\nTRIP_101,06:45:00,06:47:00,STOP_MISSING,4",
      },
    },
    {
      id: "gtfs-time-reversal",
      title: "Departure time precedes arrival time",
      description: "STOP_TIMES entry departs at 06:10:00 before arriving at 06:20:00 (4002)",
      category: "physics",
      code: "4002",
      anchor: {
        position: "after",
        snippet: "\nTRIP_101,06:20:00,06:10:00,STOP_3,5",
      },
    },
    {
      id: "gtfs-route-not-found",
      title: "Trip references missing route_id",
      description: "TRIPS record references undeclared route ROUTE_MISSING (2002)",
      category: "semantic",
      code: "2002",
      anchor: {
        position: "before",
        fallbackRegex: /^# STOP_TIMES/m,
        snippet: "ROUTE_MISSING,WEEKDAY,TRIP_FAULT\n\n",
      },
    },
    {
      id: "gtfs-parse-error",
      title: "Excessive transit leg speed",
      description: "Trip TRIP_FAST traverses 1.7 km between STOP_1 and STOP_3 in 10 seconds (> 120 km/h) (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "after",
        snippet:
          "\n# TRIPS\nroute_id,service_id,trip_id\nROUTE_14,WEEKDAY,TRIP_FAST\n# STOP_TIMES\ntrip_id,arrival_time,departure_time,stop_id,stop_sequence\nTRIP_FAST,07:00:00,07:00:00,STOP_1,1\nTRIP_FAST,07:00:10,07:00:10,STOP_3,2",
      },
    },
  ],

  simulink: [
    {
      id: "duplicate-block-name",
      title: "Duplicate Simulink block name",
      description: "Defines a second Gain block named KpGain in the same System (M7208)",
      category: "semantic",
      code: "M7208",
      anchor: {
        cstNodeTypes: ["SystemStatement"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*\n\s*\}\s*$/,
        snippet: '    Block {\n      BlockType Gain\n      Name "KpGain"\n      Gain "9.9"\n    }\n',
      },
    },
    {
      id: "unconnected-input-port",
      title: "Signal line from missing block",
      description: "Line references undeclared source block MissingSensor (M7201)",
      category: "topology",
      code: "M7201",
      anchor: {
        cstNodeTypes: ["SystemStatement"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*\n\s*\}\s*$/,
        snippet:
          '    Line {\n      SrcBlock "MissingSensor"\n      SrcPort 1\n      DstBlock "PitchError"\n      DstPort 1\n    }\n',
      },
    },
    {
      id: "non-numeric-parameter",
      title: "Non-numeric Gain parameter",
      description: "Assigns string literal invalid_gain_str to numeric Gain parameter (M7206)",
      category: "type",
      code: "M7206",
      anchor: {
        cstNodeTypes: ["SystemStatement"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*\n\s*\}\s*$/,
        snippet: '    Block {\n      BlockType Gain\n      Name "BadParamGain"\n      Gain "invalid_gain_str"\n    }\n',
      },
    },
    {
      id: "unclosed-block-syntax",
      title: "Unresolved Simulink SubSystem block",
      description: "SubSystem block UnresolvedSubsys has no defined sub-diagram (M7203)",
      category: "topology",
      code: "M7203",
      anchor: {
        cstNodeTypes: ["SystemStatement"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*\n\s*\}\s*$/,
        snippet: '    Block {\n      BlockType SubSystem\n      Name "UnresolvedSubsys"\n    }\n',
      },
    },
  ],

  easy5: [
    {
      id: "duplicate-component-id",
      title: "Duplicate EASY5 component ID",
      description: "Redefines GAIN1 servo gain component in the same schematic (7003)",
      category: "semantic",
      code: "7003",
      anchor: {
        position: "before",
        fallbackRegex: /^CONNECTIONS:/m,
        snippet: '  GAIN1 TYPE=GP/GA TITLE="Duplicate Gain" X=260 Y=200\n    XP: K=5.0\n\n',
      },
    },
    {
      id: "unstable-linear-pole",
      title: "Negative first-order time constant",
      description: "Lag block specifies negative TAU2 = -0.05 creating right-half-plane pole (7011)",
      category: "physics",
      code: "7011",
      anchor: {
        position: "before",
        fallbackRegex: /^CONNECTIONS:/m,
        snippet:
          '  UNSTABLE1 TYPE=GP/LA TITLE="Negative Time Constant" X=420 Y=270\n    XP: GAIN=1.0, TAU1=0.0, TAU2=-0.05\n\n',
      },
    },
    {
      id: "unconnected-input-port",
      title: "Connection from missing component",
      description: "Signal connection originates from undeclared component MISSING_SRC (7001)",
      category: "topology",
      code: "7001",
      anchor: {
        position: "after",
        snippet: "\n  MISSING_SRC.OUT -> GAIN1.IN",
      },
    },
    {
      id: "malformed-connection-syntax",
      title: "Incomplete EASY5 connection arrow",
      description: "Connection line terminates after '->' without destination port (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n  BROKEN_COMP.OUT ->",
      },
    },
  ],

  twentysim: [
    {
      id: "duplicate-submodel",
      title: "Duplicate bond-graph submodel R1",
      description: "Declares second resistor submodel named R1 in the same model (2002)",
      category: "semantic",
      code: "2002",
      anchor: {
        position: "before",
        fallbackRegex: /^\s*connections\b/m,
        snippet: "    R R1 (r = 25);\n",
      },
    },
    {
      id: "causality-conflict",
      title: "Effort-source causality conflict",
      description: "Adds second effort source Se on the same bond-graph junction (4001)",
      category: "physics",
      code: "4001",
      anchor: {
        position: "before",
        fallbackRegex: /^\s*connections\b/m,
        snippet: "    Se V_Conflict (effort = 12);\n",
      },
    },
    {
      id: "unresolved-reference",
      title: "Bond connects to missing submodel",
      description: "Power bond targets undeclared submodel port MISSING_C.p (2001)",
      category: "topology",
      code: "2001",
      anchor: {
        position: "before",
        fallbackRegex: /^end\s+RC;/m,
        snippet: "    j1.p => MISSING_C.p;\n",
      },
    },
    {
      id: "syntax-error",
      title: "Malformed bond connection statement",
      description: "Incomplete power bond statement missing target port and semicolon (1001)",
      category: "syntax",
      code: "1001",
      anchor: {
        position: "before",
        fallbackRegex: /^end\s+RC;/m,
        snippet: "    j1.p =>\n",
      },
    },
  ],

  jsbsim: [
    {
      id: "non-positive-empty-weight",
      title: "Negative aircraft empty weight",
      description: "Mass balance section declares negative emptywt -50.0 kg (8904)",
      category: "physics",
      code: "8904",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/mass_balance>/,
        occurrence: "first",
        position: "after-open",
        fallbackRegex: /<mass_balance>/,
        snippet: '\n    <emptywt unit="KG"> -50.0 </emptywt>',
      },
    },
    {
      id: "negative-engine-thrust",
      title: "Negative propulsion max thrust",
      description: "Engine FaultThruster declares negative max_thrust -120.0 (8908)",
      category: "physics",
      code: "8908",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/propulsion>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/propulsion>/,
        snippet: '    <engine name="FaultThruster"><max_thrust> -120.0 </max_thrust></engine>\n',
      },
    },
    {
      id: "undefined-fcs-input",
      title: "Unresolved flight-control input property",
      description: "Pure gain block references undefined FCS node bad_signal/nonexistent (8909)",
      category: "semantic",
      code: "8909",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/flight_control>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/flight_control>/,
        snippet:
          '    <channel name="FaultCh"><pure_gain name="BadGain"><input>bad_signal/nonexistent</input><gain>1.0</gain></pure_gain></channel>\n',
      },
    },
    {
      id: "unclosed-jsbsim-tag",
      title: "Non-positive reference wing area",
      description: "Metrics section declares negative wingarea -5.0 m2 (M8902)",
      category: "physics",
      code: "M8902",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/metrics>/,
        occurrence: "first",
        position: "after-open",
        fallbackRegex: /<metrics>/,
        snippet: '\n    <wingarea unit="M2"> -5.0 </wingarea>',
      },
    },
  ],

  rocets: [
    {
      id: "negative-chamber-pressure",
      title: "Negative thrust chamber pressure",
      description: "Thrust chamber FAULT_TCA specifies negative DESIGN_PC = -5.0E6 Pa (8006)",
      category: "physics",
      code: "8006",
      anchor: {
        position: "before",
        fallbackRegex: /^CONNECTIONS:/m,
        snippet: "  FAULT_TCA TYPE=CHAMBER\n    PARAMS: DESIGN_PC=-5.0E6, DESIGN_MR=3.50, THROAT_AREA=0.042\n\n",
      },
    },
    {
      id: "fluid-type-mismatch",
      title: "Propellant fluid species mismatch",
      description: "Connects LOX duct FLT_OX_LINE to LH2 valve FLT_H2_VLV (M8002)",
      category: "type",
      code: "8002",
      anchor: {
        position: "before",
        fallbackRegex: /^CONNECTIONS:/m,
        snippet:
          "  FLT_OX_LINE TYPE=LINE FLUID=LOX\n  FLT_H2_VLV TYPE=VALVE FLUID=LH2\n  LOX_TANK.OUTLET -> FLT_OX_LINE.INLET\n  FLT_OX_LINE.OUTLET -> FLT_H2_VLV.INLET\n\n",
      },
    },
    {
      id: "unconnected-fluid-port",
      title: "Unconnected valve inlet fluid port",
      description: "Control valve ORPHAN_VLV has an unconnected INLET port (M8001)",
      category: "topology",
      code: "8001",
      anchor: {
        position: "before",
        fallbackRegex: /^CONNECTIONS:/m,
        snippet: '  ORPHAN_VLV TYPE=VALVE TITLE="Unconnected Valve" FLUID=LOX\n    PARAMS: CV=0.002, POSITION=1.0\n\n',
      },
    },
    {
      id: "malformed-param-directive",
      title: "Missing propellant fluid property table",
      description: "Propellant stream specifies unloaded fluid table UNKNOWN_CRYO (M8012)",
      category: "semantic",
      code: "8012",
      anchor: {
        position: "after",
        snippet: "\n  LOX_TANK.OUTLET -> TP_LOX.INLET FLUID=UNKNOWN_CRYO",
      },
    },
  ],

  ccsds: [
    {
      id: "unrecognized-reference-frame",
      title: "Unrecognized CCSDS reference frame",
      description: "Metadata declares unknown orbital reference frame INVALID_FRAME_XYZ (M8204)",
      category: "semantic",
      code: "M8204",
      anchor: {
        position: "before",
        fallbackRegex: /^META_STOP\b/m,
        snippet: "REF_FRAME = INVALID_FRAME_XYZ\n",
      },
    },
    {
      id: "non-monotonic-ephemeris-epochs",
      title: "Non-monotonic ephemeris epoch",
      description: "State vector epoch steps backward to 00:10:00 after 00:15:00 (M8206)",
      category: "physics",
      code: "M8206",
      anchor: {
        position: "after",
        snippet: "\n2026-06-15T00:10:00.000  5500.000 720.000  4100.000  -4.500  1.000  5.800",
      },
    },
    {
      id: "sub-orbital-impact-trajectory",
      title: "Epoch zero / missing timestamp in OEM record",
      description: "Ephemeris point specifies epoch 1970-01-01T00:00:00.000Z (M8205)",
      category: "physics",
      code: "M8205",
      anchor: {
        position: "after",
        snippet: "\n1970-01-01T00:00:00.000Z  1200.000 100.000  200.000  -1.100  0.200  0.500",
      },
    },
    {
      id: "malformed-state-vector",
      title: "Invalid ephemeris epoch timestamp",
      description: "State vector epoch INVALID_TIMESTAMP cannot be parsed (M8205)",
      category: "syntax",
      code: "M8205",
      anchor: {
        position: "after",
        snippet: "\nINVALID_TIMESTAMP  6800.000 0.000  0.000  0.000  7.500  0.000",
      },
    },
  ],

  plcopen: [
    {
      id: "missing-end-if",
      title: "Division by zero in ST expression",
      description: "Constant division by zero in PLC assignment expression (M7712)",
      category: "physics",
      code: "M7712",
      anchor: {
        fallbackRegex: /\bEND_(?:PROGRAM|FUNCTION_BLOCK)\b/i,
        position: "before",
        snippet: "  HighSetpoint_m := WetWellLevel_m / 0;\n",
      },
    },
    {
      id: "undeclared-tag",
      title: "Unresolved function block invocation",
      description: "Calls undeclared function block GhostValveFB (M7713)",
      category: "semantic",
      code: "M7713",
      anchor: {
        fallbackRegex: /\bEND_(?:PROGRAM|FUNCTION_BLOCK)\b/i,
        position: "before",
        snippet: "  GhostValveFB(IN := TRUE);\n",
      },
    },
    {
      id: "type-mismatch",
      title: "String assigned to REAL variable",
      description: "Type mismatch assigning STRING literal to REAL variable WetWellLevel_m (M7705)",
      category: "type",
      code: "M7705",
      anchor: {
        fallbackRegex: /\bEND_(?:PROGRAM|FUNCTION_BLOCK)\b/i,
        position: "before",
        snippet: "  WetWellLevel_m := 'NOT_A_NUMBER';\n",
      },
    },
  ],

  automationml: [
    {
      id: "aml-dangling-internal-link",
      title: "InternalLink targets missing CAEX ID",
      description: "RefPartnerSideB references undeclared interface 9999:9998 (M8308)",
      category: "topology",
      code: "M8308",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/InstanceHierarchy>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/InstanceHierarchy>/,
        snippet: '    <InternalLink Name="BrokenLink_99" RefPartnerSideA="1001:1002" RefPartnerSideB="9999:9998"/>\n',
      },
    },
    {
      id: "aml-duplicate-caex-id",
      title: "Duplicate CAEX element GUID",
      description: 'InternalElement reuses existing CAEX ID="1001" (M8311)',
      category: "semantic",
      code: "M8311",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/InstanceHierarchy>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/InstanceHierarchy>/,
        snippet:
          '    <InternalElement Name="DuplicateCell" ID="1001" RefBaseSystemUnitPath="RobotLib/Manipulator6DOF"/>\n',
      },
    },
    {
      id: "aml-unresolved-base-class",
      title: "Unresolved RefBaseSystemUnitPath",
      description: "InternalElement references nonexistent library NonExistentLib/PhantomUnit (M8301)",
      category: "semantic",
      code: "M8301",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/InstanceHierarchy>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/InstanceHierarchy>/,
        snippet:
          '    <InternalElement Name="MissingBaseRobot" ID="3001" RefBaseSystemUnitPath="NonExistentLib/PhantomUnit"/>\n',
      },
    },
    {
      id: "unclosed-caex-tag",
      title: "Unclosed CAEX InstanceHierarchy tag",
      description: "InstanceHierarchy element omits closing tag before </CAEXFile> (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/CAEXFile>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/CAEXFile>/,
        snippet: '  <InstanceHierarchy Name="BrokenHierarchy">\n',
      },
    },
  ],

  step: [
    {
      id: "open-solid-shell",
      title: "Open B-Rep solid shell",
      description: "MANIFOLD_SOLID_BREP references an unclosed OPEN_SHELL (T1010)",
      category: "topology",
      code: "T1010",
      anchor: {
        cstNodeTypes: ["data_section"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /ENDSEC;\s*END-ISO-10303-21;/i,
        snippet:
          "#999980 = OPEN_SHELL('UnclosedShell',());\n#999981 = MANIFOLD_SOLID_BREP('BrokenOpenSolid',#999980);\n",
      },
    },
    {
      id: "unresolved-entity-ref",
      title: "Unresolved entity reference #999999",
      description: "References nonexistent STEP entity #999999 (T1005)",
      category: "semantic",
      code: "T1005",
      anchor: {
        cstNodeTypes: ["data_section"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /ENDSEC;\s*END-ISO-10303-21;/i,
        snippet: "#999990 = DEFINITIONAL_REPRESENTATION('FaultRef',(#999999),#43);\n",
      },
    },
    {
      id: "zero-direction-vector",
      title: "Degenerate zero-length direction",
      description: "DIRECTION vector has zero magnitude (T1011)",
      category: "physics",
      code: "T1011",
      anchor: {
        cstNodeTypes: ["data_section"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /ENDSEC;\s*END-ISO-10303-21;/i,
        snippet: "#999991 = DIRECTION('ZeroNormal',(0.0,0.0,0.0));\n",
      },
    },
    {
      id: "duplicate-entity-id",
      title: "Duplicate entity ID #10",
      description: "Redefines existing STEP entity #10 (T1006)",
      category: "semantic",
      code: "T1006",
      anchor: {
        cstNodeTypes: ["data_section"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /ENDSEC;\s*END-ISO-10303-21;/i,
        snippet: "#10 = CARTESIAN_POINT('DuplicateOrigin',(1.0,2.0,3.0));\n",
      },
    },
  ],

  qif: [
    {
      id: "illegal-mmc-cylindricity",
      title: "Illegal MMC modifier on Cylindricity",
      description: "ASME Y14.5 forbids MMC on form tolerances (M8104)",
      category: "physics",
      code: "M8104",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/CharacteristicDefinitions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/CharacteristicDefinitions>/,
        snippet:
          '      <CylindricityCharacteristicDefinition id="999"><ToleranceValue>0.02</ToleranceValue><MaterialModifier>MAXIMUM</MaterialModifier></CylindricityCharacteristicDefinition>\n',
      },
    },
    {
      id: "out-of-tolerance-pass",
      title: "Out-of-tolerance CMM actual marked PASS",
      description: "Measured deviation 0.085 exceeds 0.015 flatness tolerance while claiming PASS (M8108)",
      category: "physics",
      code: "M8108",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/MeasuredCharacteristics>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/MeasuredCharacteristics>/,
        snippet:
          '      <GeometricCharacteristicActual id="995"><CharacteristicNominalId>20</CharacteristicNominalId><PartSerialNumber>SN-FAIL</PartSerialNumber><Value>0.085</Value><Status>PASS</Status></GeometricCharacteristicActual>\n',
      },
    },
    {
      id: "negative-tolerance",
      title: "Negative tolerance value",
      description: "Tolerance zone value must be strictly positive (M8110)",
      category: "physics",
      code: "M8110",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/CharacteristicDefinitions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/CharacteristicDefinitions>/,
        snippet:
          '      <FlatnessCharacteristicDefinition id="998"><ToleranceValue>-0.015</ToleranceValue></FlatnessCharacteristicDefinition>\n',
      },
    },
    {
      id: "dangling-drf-ref",
      title: "Unresolved DatumReference label",
      description: "Characteristic references nonexistent datum label Z (M8101)",
      category: "semantic",
      code: "M8101",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/CharacteristicDefinitions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/CharacteristicDefinitions>/,
        snippet:
          '      <PositionCharacteristicDefinition id="997"><ToleranceValue>0.05</ToleranceValue><DatumReference datumLabel="Z"/></PositionCharacteristicDefinition>\n',
      },
    },
  ],

  scad: [
    {
      id: "mixed-2d-3d-boolean",
      title: "Mixed 2D/3D CSG boolean mismatch",
      description: "Combines 2D circle() and 3D cube() inside union() (SCAD_MIXED_2D_3D_BOOLEAN)",
      category: "type",
      code: "SCAD_MIXED_2D_3D_BOOLEAN",
      anchor: {
        position: "after",
        snippet: "\nunion() { circle(r = 10); cube([10, 10, 5]); }",
      },
    },
    {
      id: "division-by-zero",
      title: "Constant-folded division by zero",
      description: "Divides stance_half_w expression by literal zero (SCAD_DIVISION_BY_ZERO)",
      category: "physics",
      code: "SCAD_DIVISION_BY_ZERO",
      anchor: {
        position: "after",
        snippet: "\nfault_ratio = stance_half_w / 0;",
      },
    },
    {
      id: "zero-radius-cylinder",
      title: "Zero-radius cylinder",
      description: "Degenerate cylinder with r = 0 (SCAD_INVALID_DIMENSION)",
      category: "physics",
      code: "SCAD_INVALID_DIMENSION",
      anchor: {
        position: "after",
        snippet: "\ncylinder(h = 12.0, r = 0, center = true);",
      },
    },
    {
      id: "undefined-variable",
      title: "Undefined variable reference",
      description: "Transform references undeclared parameter missing_offset_z (SCAD_UNDEFINED_VARIABLE)",
      category: "semantic",
      code: "SCAD_UNDEFINED_VARIABLE",
      anchor: {
        position: "after",
        snippet: "\ntranslate([0, 0, missing_offset_z]) sphere(r = 5);",
      },
    },
  ],

  usd: [
    {
      id: "dangling-prim-rel",
      title: "Dangling relationship target",
      description: "Relationship targets a nonexistent prim path (USD1002)",
      category: "semantic",
      code: "USD1002",
      anchor: {
        cstNodeTypes: ["prim_spec", "prim_definition"],
        occurrence: "last",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: "    rel fault:target = </Microduck/NonExistentLink>\n",
      },
    },
    {
      id: "invalid-joint-axis",
      title: "Invalid PhysicsRevoluteJoint axis token",
      description: "Joint specifies invalid axis token W instead of X, Y, or Z (USD1007)",
      category: "type",
      code: "USD1007",
      anchor: {
        cstNodeTypes: ["prim_spec", "prim_definition"],
        occurrence: "last",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: '    def PhysicsRevoluteJoint "fault_axis_joint" {\n        uniform token physics:axis = "W"\n    }\n',
      },
    },
    {
      id: "negative-mass-inertia",
      title: "Non-positive physics mass and negative inertia",
      description: "Prim declares negative physics:mass and diagonalInertia (USD1004/USD1005)",
      category: "physics",
      code: "USD1004",
      anchor: {
        cstNodeTypes: ["prim_spec", "prim_definition"],
        occurrence: "last",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: "    float physics:mass = -5.0\n    float3 physics:diagonalInertia = (-1.0, 0.5, 0.5)\n",
      },
    },
    {
      id: "inverted-joint-limits",
      title: "Inverted revolute joint limits",
      description: "Joint lowerLimit 180.0 exceeds upperLimit -180.0 (USD1006)",
      category: "physics",
      code: "USD1006",
      anchor: {
        cstNodeTypes: ["prim_spec", "prim_definition"],
        occurrence: "last",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet:
          '    def PhysicsRevoluteJoint "fault_limit_joint" {\n        float physics:lowerLimit = 180.0\n        float physics:upperLimit = -180.0\n    }\n',
      },
    },
  ],

  fea: [
    {
      id: "zero-elastic-modulus",
      title: "Zero Young's elastic modulus",
      description: "Material ZERO_MAT specifies E = 0.0 causing singular stiffness matrix (7401)",
      category: "physics",
      code: "7401",
      anchor: {
        position: "before",
        fallbackRegex: /^\*STEP\b/m,
        snippet: "*MATERIAL, NAME=ZERO_MAT\n*ELASTIC\n0.0, 0.30\n",
      },
    },
    {
      id: "poisson-ratio-limit",
      title: "Poisson's ratio exceeds 0.50 limit",
      description: "Isotropic elasticity specifies nu = 0.55 violating thermodynamic stability (7402)",
      category: "physics",
      code: "7402",
      anchor: {
        position: "before",
        fallbackRegex: /^\*STEP\b/m,
        snippet: "*MATERIAL, NAME=AUXETIC_ERR\n*ELASTIC\n70.0E9, 0.55\n",
      },
    },
    {
      id: "missing-material-definition",
      title: "Solid section references missing material",
      description: "SOLID SECTION binds ELSET=EALL to undeclared UNDEFINED_ALLOY (7405)",
      category: "semantic",
      code: "7405",
      anchor: {
        position: "before",
        fallbackRegex: /^\*BOUNDARY\b/m,
        snippet: "*SOLID SECTION, ELSET=EALL, MATERIAL=UNDEFINED_ALLOY\n",
      },
    },
    {
      id: "degenerate-element-nodes",
      title: "Collapsed hexahedral element connectivity",
      description: "C3D8 element 99 repeats node 1 across all bottom vertices (7406)",
      category: "topology",
      code: "7406",
      anchor: {
        position: "before",
        fallbackRegex: /^\*MATERIAL\b/m,
        snippet: "99, 1, 1, 1, 1, 5, 6, 7, 8\n",
      },
    },
  ],

  cfd: [
    {
      id: "unphysical-freestream-mach",
      title: "Negative freestream Mach number",
      description: "SU2 configuration specifies unphysical MACH_NUMBER= -0.45 (7305)",
      category: "physics",
      code: "7305",
      anchor: {
        position: "before",
        fallbackRegex: /^ITER=/m,
        snippet: "MACH_NUMBER= -0.45\n",
      },
    },
    {
      id: "negative-surface-area",
      title: "Negative aerodynamic reference area",
      description: "REF_AREA= -1.5 yields invalid force/moment coefficient normalization (7307)",
      category: "physics",
      code: "7307",
      anchor: {
        position: "before",
        fallbackRegex: /^MARKER_EULER=/m,
        snippet: "REF_AREA= -1.5\n",
      },
    },
    {
      id: "unresolved-mesh-file",
      title: "Unresolved SU2 mesh file reference",
      description: "MESH_FILENAME points to nonexistent mesh_NACA_missing.su2 (7302)",
      category: "semantic",
      code: "7302",
      anchor: {
        position: "after",
        snippet: "\nMESH_FILENAME= missing_phantom_mesh.su2",
      },
    },
    {
      id: "malformed-su2-option",
      title: "Missing SU2 configuration option value",
      description: "CFL_NUMBER= directive lacks scalar numeric argument (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nCFL_NUMBER=",
      },
    },
  ],
};
