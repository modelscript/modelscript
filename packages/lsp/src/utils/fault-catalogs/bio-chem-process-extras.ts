// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Multi-fault catalog entries for the 14 missing process engineering, molecular dynamics,
 * systems biology, pharmacokinetics, cheminformatics, and lab automation languages
 * (`dexpi`, `batchml`, `dwsim`, `thermoml`, `lammps`, `gromacs`, `inchi`, `pharmml`,
 * `mmcif`, `cobra`, `kappa`, `autoprotocol`, `allotrope`, `physicell`).
 */
export const BIO_CHEM_PROCESS_EXTRAS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  dexpi: [
    {
      id: "dangling-piping-connection",
      title: "Dangling DEXPI piping connection",
      description: "Adds a PipingNetworkSegment referencing nonexistent nozzle NZ_MISSING_99 (M8904)",
      category: "topology",
      code: "M8904",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/PipingNetworkSystem>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/PipingNetworkSystem>/,
        snippet:
          '    <PipingNetworkSegment ID="SEG_FAULT" TagName="100-P-FAULT" ComponentClass="PipingNetworkSegment"><Connection FromID="NZ_P101_D" ToID="NZ_MISSING_99"/></PipingNetworkSegment>\n  ',
      },
    },
    {
      id: "duplicate-tag-name",
      title: "Duplicate DEXPI equipment tag",
      description: "Declares duplicate equipment TagName P-101 violating plant tag uniqueness (M8902)",
      category: "semantic",
      code: "M8902",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <Equipment ID="EQ_P101_DUP" TagName="P-101" ComponentClass="CentrifugalPump"/>\n',
      },
    },
    {
      id: "malformed-dexpi-tag",
      title: "Unclosed DEXPI Equipment element",
      description: "Injects an unclosed <Equipment> XML tag causing a structural parse error (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <Equipment ID="EQ_BROKEN" TagName="V-999"\n',
      },
    },
  ],

  batchml: [
    {
      id: "dangling-transition-ref",
      title: "Dangling BatchML transition reference",
      description: "Adds a Transition referencing undefined step ID S_NONEXISTENT (M8954)",
      category: "topology",
      code: "M8954",
      anchor: {
        fallbackRegex: /<\/ProcedureLogic>/,
        position: "before",
        snippet:
          "      <Transition><ID>T_FAULT</ID><FromStepID>S_BEGIN</FromStepID><ToStepID>S_NONEXISTENT</ToStepID><Condition>Fault == true</Condition></Transition>\n",
      },
    },
    {
      id: "duplicate-recipe-id",
      title: "Duplicate BatchML step identifier",
      description: "Redeclares existing step identifier S_BEGIN in MasterRecipe (M8952)",
      category: "semantic",
      code: "M8952",
      anchor: {
        fallbackRegex: /<\/ProcedureLogic>/,
        position: "before",
        snippet: "      <Step><ID>S_BEGIN</ID><RecipeElementType>Operation</RecipeElementType></Step>\n",
      },
    },
    {
      id: "unclosed-batchml-tag",
      title: "Unclosed BatchML Step element",
      description: "Injects an unclosed <Step> XML tag inside BatchInformation (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <Step><ID>S_BROKEN</ID>\n",
      },
    },
  ],

  dwsim: [
    {
      id: "invalid-stream-thermo",
      title: "Sub-zero Kelvin temperature & negative pressure",
      description: "Adds a MaterialStream with T=-50 K and P=-101325 Pa violating thermodynamic bounds (M9605)",
      category: "physics",
      code: "M9605",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/SimulationObjects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SimulationObjects>/,
        snippet:
          "    <SimulationObject><Name>FAULT-STREAM</Name><Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type><PropertyPackage>PP_SRK</PropertyPackage><Temperature>-50.0</Temperature><Pressure>-101325.0</Pressure></SimulationObject>\n  ",
      },
    },
    {
      id: "unresolved-property-package",
      title: "Unresolved DWSIM property package",
      description: "References undefined thermodynamic package PP_UNDEFINED_EOS (M9603)",
      category: "semantic",
      code: "M9603",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/SimulationObjects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SimulationObjects>/,
        snippet:
          "    <SimulationObject><Name>FAULT-PKG</Name><Type>DWSIM.Thermodynamics.Streams.MaterialStream</Type><PropertyPackage>PP_UNDEFINED_EOS</PropertyPackage></SimulationObject>\n  ",
      },
    },
    {
      id: "unclosed-dwsim-tag",
      title: "Malformed DWSIM XML element",
      description: "Injects an unclosed <SimulationObject> tag in DWSIM XML (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <SimulationObject><Name>BROKEN_UNIT</Name>\n",
      },
    },
  ],

  thermoml: [
    {
      id: "negative-temperature",
      title: "Negative Kelvin temperature & mole fraction > 1",
      description:
        "Injects a Temperature Variable and NumValues block with T=-10 K violating thermodynamic bounds (M9654)",
      category: "physics",
      code: "M9654",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/PureOrMixtureData>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/PureOrMixtureData>/,
        snippet:
          "    <Variable><nVarNumber>3</nVarNumber><VariableType><eTemperature>Temperature, K</eTemperature></VariableType></Variable>\n    <NumValues><VariableValue><nVarNumber>3</nVarNumber><nVarValue>-10.0</nVarValue></VariableValue><PropertyValue><nPropNumber>1</nPropNumber><nPropValue>935.2</nPropValue></PropertyValue></NumValues>\n  ",
      },
    },
    {
      id: "missing-compound-ref",
      title: "Missing ThermoML compound reference",
      description: "References undeclared compound nOrgNum=99 inside PureOrMixtureData (M9653)",
      category: "semantic",
      code: "M9653",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/PureOrMixtureData>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/PureOrMixtureData>/,
        snippet: "    <Component><RegNum><nOrgNum>99</nOrgNum></RegNum></Component>\n  ",
      },
    },
    {
      id: "unclosed-thermoml-tag",
      title: "Unclosed ThermoML XML element",
      description: "Injects an unclosed <Compound> element in ThermoML DataReport (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <Compound><sCommonName>unclosed_species</sCommonName>\n",
      },
    },
  ],

  lammps: [
    {
      id: "non-positive-timestep",
      title: "Non-positive LAMMPS integration timestep",
      description: "Sets timestep to -0.005 violating numerical integration stability bounds (M9504)",
      category: "physics",
      code: "M9504",
      anchor: {
        position: "after",
        snippet: "\ntimestep        -0.005",
      },
    },
    {
      id: "invalid-units-style",
      title: "Invalid LAMMPS units style & pair_coeff",
      description: "Declares unsupported units style 'furlong' with negative pair energy (M9505)",
      category: "semantic",
      code: "M9505",
      anchor: {
        position: "after",
        snippet: "\nunits           furlong\npair_coeff      1 1 -2.5 1.0 2.5",
      },
    },
    {
      id: "malformed-lammps-fix",
      title: "Malformed LAMMPS command syntax",
      description: "Appends an invalid token sequence triggering a LAMMPS GLR syntax error (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n??? invalid_lammps_syntax",
      },
    },
  ],

  gromacs: [
    {
      id: "non-positive-nsteps-dt",
      title: "Non-positive MD timestep & step count",
      description: "Sets dt = -0.002 and nsteps = 0 in GROMACS .mdp parameters (M9602)",
      category: "physics",
      code: "M9602",
      anchor: {
        position: "after",
        snippet: "\ndt              = -0.002\nnsteps          = 0",
      },
    },
    {
      id: "thermostat-group-mismatch",
      title: "Thermostat temperature-group mismatch",
      description: "Specifies 1 tau_t value for 2 tc-grps groups violating MDP coupling parity (M9606)",
      category: "semantic",
      code: "M9606",
      anchor: {
        position: "after",
        snippet: "\ntc-grps         = Protein Membrane\ntau_t           = 0.1",
      },
    },
    {
      id: "malformed-mdp-entry",
      title: "Malformed MDP key-value syntax",
      description: "Appends an MDP directive missing its assignment operator and value (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nintegrator_broken_key ===",
      },
    },
  ],

  inchi: [
    {
      id: "invalid-inchi-prefix",
      title: "Invalid InChI version prefix",
      description: "Appends a chemical identifier with unsupported InChI=99Z prefix (M9601)",
      category: "type",
      code: "M9601",
      anchor: {
        position: "after",
        snippet: "\nInChI=99Z/C6H6/c1-2-4-6-5-3-1/h1-6H InvalidPrefix",
      },
    },
    {
      id: "invalid-formula-layer",
      title: "Invalid molecular formula layer",
      description: "Appends an InChI string with negative stoichiometry atom count C-2H6 (M9603)",
      category: "semantic",
      code: "M9603",
      anchor: {
        position: "after",
        snippet: "\nInChI=1S/C-2H6O/c1-2-3 BadStoichiometry",
      },
    },
    {
      id: "unclosed-smarts-ring",
      title: "Unbalanced SMARTS bracket & unclosed ring",
      description: "Appends a SMARTS/SMIRKS pattern with unclosed atom bracket and ring digit (M9604)",
      category: "syntax",
      code: "M9604",
      anchor: {
        position: "after",
        snippet: "\n[C:1(=O)[OH]1 BrokenSmarts",
      },
    },
  ],

  pharmml: [
    {
      id: "negative-clearance-volume",
      title: "Negative PK clearance parameter",
      description: "Declares population clearance CL = -5.0 L/h violating physiological positivity (M9403)",
      category: "physics",
      code: "M9403",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/ParameterModel>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ParameterModel>/,
        snippet:
          '      <PopulationParameter symbId="CL_NEG"><ct:Assign><ct:Real>-5.0</ct:Real></ct:Assign></PopulationParameter>\n    ',
      },
    },
    {
      id: "undefined-observation-output",
      title: "Undefined PharmML observation variable",
      description: "References undeclared structural output Y_MISSING in ObservationModel (M9404)",
      category: "semantic",
      code: "M9404",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/ModelDefinition>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ModelDefinition>/,
        snippet:
          '    <ObservationModel blkId="om_fault"><ContinuousData><Standard symbId="obs_fault"><Output><ct:SymbRef symbIdRef="Y_MISSING"/></Output></Standard></ContinuousData></ObservationModel>\n  ',
      },
    },
    {
      id: "unclosed-pharmml-tag",
      title: "Malformed unclosed PharmML element",
      description: "Injects an unclosed <PopulationParameter> tag in PharmML XML (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <PopulationParameter symbId="BROKEN_PARAM">\n',
      },
    },
  ],

  mmcif: [
    {
      id: "unknown-entity-ref",
      title: "Unknown mmCIF entity & chain reference",
      description: "Appends an ATOM record referencing undeclared entity 99 and chain Z9 (M9703)",
      category: "semantic",
      code: "M9703",
      anchor: {
        position: "after",
        snippet: "\nATOM 999 C CA ALA Z9 99 1 1.000 2.000 3.000 1.00 15.00",
      },
    },
    {
      id: "malformed-coordinate",
      title: "Non-numeric Cartn_x & invalid occupancy",
      description: "Appends an ATOM row with non-numeric coordinate NaN_X and negative B-factor (M9702)",
      category: "physics",
      code: "M9702",
      anchor: {
        position: "after",
        snippet: "\nATOM 998 N N ALA A 1 1 NaN_X 0.000 0.000 -2.00 -5.00",
      },
    },
    {
      id: "unclosed-mmcif-string",
      title: "Unterminated mmCIF quoted value",
      description: "Appends an mmCIF data item with an unclosed single-quoted literal (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n_struct.title 'unterminated mmCIF title",
      },
    },
  ],

  cobra: [
    {
      id: "inverted-flux-bounds",
      title: "Inverted COBRA reaction flux bounds",
      description: "Adds a reaction with lower_bound (500) exceeding upper_bound (100) (M9703)",
      category: "physics",
      code: "M9703",
      anchor: {
        fallbackRegex: /"reactions"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n    { "id": "R_INVERTED", "metabolites": { "MISSING_MET_C": -1 }, "lower_bound": 500.0, "upper_bound": 100.0 },',
      },
    },
    {
      id: "undefined-metabolite-ref",
      title: "Undefined COBRA compartment reference",
      description: "Injects a metabolite referencing undefined compartment 'mito_missing' (M9702)",
      category: "semantic",
      code: "M9702",
      anchor: {
        fallbackRegex: /"metabolites"\s*:\s*\[/,
        position: "after",
        snippet: '\n    { "id": "fault_pyr", "name": "Fault Pyruvate", "compartment": "mito_missing" },',
      },
    },
    {
      id: "invalid-json-syntax",
      title: "Malformed COBRA JSON token",
      description: "Injects an unclosed JSON array fragment before the root closing brace (M9701)",
      category: "syntax",
      code: "M9701",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: ',\n  "_broken_json": [1, 2,\n',
      },
    },
  ],

  kappa: [
    {
      id: "negative-rate-constant",
      title: "Negative Kappa reaction rate constant",
      description: "Declares a Kappa rule with negative rate constant -0.25 (M9524)",
      category: "physics",
      code: "M9524",
      anchor: {
        position: "after",
        snippet: "\n%var: 'k_neg' -0.25\n'fault_neg_rate' L(r[.]) -> L(r[.]) @ k_neg",
      },
    },
    {
      id: "undeclared-agent-site",
      title: "Undeclared agent & dangling bond index",
      description: "Uses undeclared agent GhostAgent and dangling bond index [9] in rule (M9521)",
      category: "topology",
      code: "M9521",
      anchor: {
        position: "after",
        snippet: "\n'fault_rule' GhostAgent(x[9]) -> GhostAgent(x[.]) @ 0.1",
      },
    },
    {
      id: "malformed-kappa-rule",
      title: "Malformed Kappa rule syntax",
      description: "Appends an unclosed Kappa agent pattern missing closing parenthesis (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n%agent: BrokenAgent(site1, {unclosed",
      },
    },
  ],

  autoprotocol: [
    {
      id: "negative-volume-duration",
      title: "Negative liquid-handling volume",
      description: "Injects a dispense instruction with negative volume '-50:microliter' (M9542)",
      category: "physics",
      code: "M9542",
      anchor: {
        fallbackRegex: /"instructions"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n    { "op": "dispense", "object": "pcr_plate", "columns": [{ "column": 0, "volume": "-50:microliter" }] },',
      },
    },
    {
      id: "undefined-container-ref",
      title: "Undefined Autoprotocol container ref",
      description: "References undeclared container 'ghost_plate_96' not present in refs (M9541)",
      category: "semantic",
      code: "M9541",
      anchor: {
        fallbackRegex: /"instructions"\s*:\s*\[/,
        position: "after",
        snippet: '\n    { "op": "spin", "object": "ghost_plate_96", "duration": "1:minute" },',
      },
    },
    {
      id: "autoprotocol-json-syntax",
      title: "Malformed Autoprotocol JSON entry",
      description: "Injects an unclosed JSON string/array causing JSON parse failure (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: ',\n  "_broken_op": { "op": "unterminated\n',
      },
    },
  ],

  allotrope: [
    {
      id: "negative-peak-area",
      title: "Negative chromatography peak area",
      description: "Injects a peak record with negative area -420.5 and retention time -1.2 (M9604)",
      category: "physics",
      code: "M9604",
      anchor: {
        fallbackRegex: /"peak"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n              { "peak identifier": "PK_FAULT", "peak retention time": { "value": -1.2, "unit": "min" }, "peak area": { "value": -420.5, "unit": "mAU*s" } },',
      },
    },
    {
      id: "invalid-measurement-unit",
      title: "Invalid Allotrope measurement unit",
      description: "Injects a wavelength quantity using invalid unit 'furlongs' (M9603)",
      category: "type",
      code: "M9603",
      anchor: {
        fallbackRegex: /"measurement identifier"\s*:\s*"[^"]*",/,
        position: "after",
        snippet: '\n          "fault_wavelength": { "value": 280, "unit": "furlongs" },',
      },
    },
    {
      id: "allotrope-json-syntax",
      title: "Malformed ASM JSON entry",
      description: "Injects an unclosed ASM JSON object triggering parse error (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: ',\n  "_broken_asm": [true, false,\n',
      },
    },
  ],

  physicell: [
    {
      id: "negative-diffusion-coeff",
      title: "Negative substrate diffusion coefficient",
      description: "Injects a substrate with negative diffusion_coefficient=-1000.0 (M9702)",
      category: "physics",
      code: "M9702",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/microenvironment_setup>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/microenvironment_setup>/,
        snippet:
          '    <variable name="fault_toxin" ID="99"><physical_parameter_set><diffusion_coefficient>-1000.0</diffusion_coefficient></physical_parameter_set></variable>\n  ',
      },
    },
    {
      id: "non-positive-dt",
      title: "Non-positive PhysiCell integration dt",
      description: "Replaces dt_diffusion with non-positive value -0.01 (M9705)",
      category: "semantic",
      code: "M9705",
      anchor: {
        position: "replace-match",
        replacePattern: /<dt_diffusion[^>]*>[^<]*<\/dt_diffusion>/,
        fallbackRegex: /<dt_diffusion[^>]*>[^<]*<\/dt_diffusion>/,
        snippet: '<dt_diffusion units="min">-0.01</dt_diffusion>',
      },
    },
    {
      id: "unclosed-physicell-tag",
      title: "Malformed unclosed PhysiCell XML tag",
      description: "Injects an unclosed <cell_definition> XML element (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <cell_definition name="broken_cell" ID="99">\n',
      },
    },
  ],
};
