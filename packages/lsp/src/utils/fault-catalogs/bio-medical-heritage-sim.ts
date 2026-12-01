// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Domain-authentic, order-independent stackable fault catalog for bio/medical,
 * chemistry, C/Fortran, heritage 1960s-1980s simulation, HDL/EDA, nuclear/thermal/aero,
 * optimization, CAD/CAM/FEA/CFD, hydrology, seismic, and astronomy formats (68 slugs).
 */
export const BIO_MEDICAL_HERITAGE_SIM_FAULTS: Record<string, readonly FaultDefinition[]> = {
  sbml: [
    {
      id: "undefined-compartment",
      title: "Species references undefined compartment",
      description: "Declares species ATP_FAULT in nonexistent compartment mitochondria_missing (M8802)",
      category: "semantic",
      code: "M8802",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfSpecies>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfSpecies>/,
        snippet:
          '      <species id="ATP_FAULT" name="MissingCompartmentSpecies" compartment="mitochondria_missing" initialConcentration="1.0" />\n    ',
      },
    },
    {
      id: "negative-concentration",
      title: "Negative initial species concentration",
      description: "Species NADH_NEG specifies non-physical negative concentration (M8805)",
      category: "physics",
      code: "M8805",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfSpecies>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfSpecies>/,
        snippet:
          '      <species id="NADH_NEG" name="NegativeConc" compartment="cytosol" initialConcentration="-2.5" />\n    ',
      },
    },
    {
      id: "undefined-reaction-species",
      title: "Reaction references undeclared reactant",
      description: "Reaction R_FAULT consumes nonexistent species NON_EXISTENT_METABOLITE (M8803)",
      category: "topology",
      code: "M8803",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfReactions>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfReactions>/,
        snippet:
          '      <reaction id="R_FAULT" name="DanglingReaction" reversible="false">\n        <listOfReactants><speciesReference species="NON_EXISTENT_METABOLITE" stoichiometry="1" /></listOfReactants>\n      </reaction>\n    ',
      },
    },
    {
      id: "unclosed-sbml-tag",
      title: "Negative SBML compartment size",
      description: "Compartment cytosol_neg specifies non-physical negative volume -1.0 (M8804)",
      category: "physics",
      code: "M8804",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfCompartments>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfCompartments>/,
        snippet: '      <compartment id="cytosol_neg" name="InvalidCompartment" size="-1.0" constant="true" />\n    ',
      },
    },
  ],

  antimony: [
    {
      id: "undefined-species",
      title: "Undefined symbol in reaction rate law",
      description: "Reaction J_fault rate law references undeclared constant k_undefined_rate (M9005)",
      category: "semantic",
      code: "M9005",
      anchor: {
        fallbackRegex: /^\s*end\s*$/m,
        position: "before",
        snippet: "  J_fault: m_LacI => p_LacI; k_undefined_rate * m_LacI;\n",
      },
    },
    {
      id: "negative-compartment",
      title: "Negative compartment volume",
      description: "Compartment volume must be strictly positive (M8804)",
      category: "physics",
      code: "M8804",
      anchor: {
        fallbackRegex: /^\s*end\s*$/m,
        position: "before",
        snippet: "  compartment invalid_cell = -1.0;\n",
      },
    },
    {
      id: "duplicate-reaction",
      title: "Duplicate reaction identifier",
      description: "Redeclares reaction J_tx_LacI in the same Antimony model (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        fallbackRegex: /^\s*end\s*$/m,
        position: "before",
        snippet: "  J_tx_LacI: => p_TetR; alpha * 0.5;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "Reaction missing kinetic rate law",
      description: "Reaction J_norate declares reactants/products without a rate law expression (M9003)",
      category: "syntax",
      code: "M9003",
      anchor: {
        fallbackRegex: /^\s*end\s*$/m,
        position: "before",
        snippet: "  J_norate: m_LacI => p_LacI;\n",
      },
    },
  ],

  cantera: [
    {
      id: "unbalanced-reaction",
      title: "Stoichiometrically unbalanced reaction",
      description: "Reaction H2 + O2 <=> H2O violates oxygen atom conservation (CTI-STOICH)",
      category: "physics",
      code: "CTI-STOICH",
      anchor: {
        position: "after",
        snippet: '\nreaction("H2 + O2 <=> H2O", [1.0e12, 0.0, 5000.0])',
      },
    },
    {
      id: "negative-temperature",
      title: "Negative NASA-7 minimum temperature bound",
      description: "Species H2_CRYO specifies non-positive NASA-7 Tmin = -150.0 K (M9205)",
      category: "physics",
      code: "M9205",
      anchor: {
        fallbackRegex: /^reaction\(/m,
        position: "before",
        snippet:
          'species(name="H2_CRYO", atoms="H:2", thermo=(NASA([-150.0, 1000.0], [2.344, 7.981e-3, -1.948e-5, 2.016e-8, -7.376e-12, -917.9, 0.683]), NASA([1000.0, 3500.0], [3.337, -4.940e-5, 4.995e-7, -1.796e-10, 2.003e-14, -950.2, -3.205])))\n',
      },
    },
    {
      id: "undeclared-species",
      title: "Reaction references undeclared species",
      description: "Reaction uses CH4_UNDECLARED not listed in ideal_gas species (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: '\nreaction("CH4_UNDECLARED + O2 <=> OH + H", [2.0e13, 0.0, 12000.0])',
      },
    },
    {
      id: "unclosed-reaction-call",
      title: "Unclosed Cantera reaction directive",
      description: "Missing closing bracket and parenthesis in Arrhenius parameters (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: '\nreaction("H + H <=> H2", [1.0e15, 0.0',
      },
    },
  ],

  smiles: [
    {
      id: "unclosed-ring",
      title: "Unclosed SMILES ring closure digit",
      description: "Ring closure label '1' is opened without a matching closing atom (SMI-RING)",
      category: "syntax",
      code: "SMI-RING",
      anchor: {
        position: "after",
        snippet: "\nc1ccccc\tUnclosedBenzeneRing",
      },
    },
    {
      id: "hypervalent-carbon",
      title: "Pentavalent carbon valence violation",
      description: "Carbon atom bonded to five substituents exceeds octet valence (SMI-VALENCE)",
      category: "physics",
      code: "SMI-VALENCE",
      anchor: {
        position: "after",
        snippet: "\nC(C)(C)(C)(C)C\tPentavalentCarbonFault",
      },
    },
    {
      id: "unmatched-paren-branch",
      title: "Unbalanced SMILES branch parenthesis",
      description: "Branch opening parenthesis lacks closing delimiter (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nCC(=O)O(CC\tUnbalancedBranchParen",
      },
    },
    {
      id: "invalid-aromatic-atom",
      title: "Unknown bracket atom symbol [Xz]",
      description: "Molecular graph references nonexistent element symbol Xz (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\nc1ccc[Xz]c1\tUnknownElementSymbol",
      },
    },
  ],

  nmtran: [
    {
      id: "undeclared-theta",
      title: "Out-of-bounds THETA index reference",
      description: "References THETA(99) beyond the declared $THETA vector length (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\$ERROR\b/m,
        position: "before",
        snippet: "  CL_FAULT = THETA(99) * EXP(ETA(1))\n",
      },
    },
    {
      id: "negative-omega-variance",
      title: "Negative $OMEGA random-effect variance",
      description: "Inter-individual variability variance must be non-negative (PK-OMEGA)",
      category: "physics",
      code: "PK-OMEGA",
      anchor: {
        fallbackRegex: /^\$ESTIMATION\b/m,
        position: "before",
        snippet: "$OMEGA -0.05\n",
      },
    },
    {
      id: "inverted-theta-bounds",
      title: "Inverted $THETA parameter bounds",
      description: "Lower bound exceeds initial estimate and upper bound in $THETA (PK-BOUNDS)",
      category: "physics",
      code: "PK-BOUNDS",
      anchor: {
        fallbackRegex: /^\$OMEGA\b/m,
        position: "before",
        snippet: "  (50.0, 10.0, 5.0) ; INVERTED_BOUNDS\n",
      },
    },
    {
      id: "malformed-control-record",
      title: "Out-of-bounds ETA index reference",
      description: "References ETA(99) beyond the declared $OMEGA random-effect block (M9405)",
      category: "semantic",
      code: "M9405",
      anchor: {
        fallbackRegex: /^\$ERROR\b/m,
        position: "before",
        snippet: "  KA_FAULT = ETA(99)\n",
      },
    },
  ],

  mlxtran: [
    {
      id: "undeclared-pk-param",
      title: "Undeclared PK rate parameter",
      description: "Equation references k_missing not declared in input list (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nCL_out = k_missing * A_central",
      },
    },
    {
      id: "missing-ode-init",
      title: "Uninitialized ghost compartment ODE",
      description: "Introduces ddt_A_ghost differential state without compartment binding (PK-ODE)",
      category: "topology",
      code: "PK-ODE",
      anchor: {
        position: "after",
        snippet: "\nddt_A_ghost = -0.1 * A_ghost",
      },
    },
    {
      id: "twin-drift",
      title: "@twin cross-file parameter drift",
      description: "Injects an undeclared parameter override V_twin_missing in @twin alignment (M9422)",
      category: "digital-thread",
      code: "M9422",
      anchor: {
        fallbackRegex: /^OUTPUT:/m,
        position: "before",
        snippet: "; @twin: V <-> PKModel::Compartment.Volume_L\nV_override = -5.0 * V_twin_missing\n",
      },
    },
    {
      id: "unclosed-section-header",
      title: "Self-referential PK compartment transfer",
      description: "PK macro defines a self-transfer from A_central back to A_central (M9430)",
      category: "topology",
      code: "M9430",
      anchor: {
        position: "after",
        snippet: "\ntransfer(from = A_central, to = A_central)",
      },
    },
  ],

  nmodl: [
    {
      id: "undeclared-state-var",
      title: "State variable missing DERIVATIVE ODE",
      description: "Declares STATE s_orphan without a corresponding derivative equation (M9443)",
      category: "semantic",
      code: "M9443",
      anchor: {
        fallbackRegex: /^BREAKPOINT\b/m,
        position: "before",
        snippet: "STATE {\n  s_orphan\n}\n",
      },
    },
    {
      id: "negative-conductance",
      title: "Non-physical positive potassium reversal potential",
      description: "Potassium reversal potential ek = +25.0 mV violates biophysical polarity (M9446)",
      category: "physics",
      code: "M9446",
      anchor: {
        fallbackRegex: /\n\}\s*\nSTATE\b/,
        position: "before",
        snippet: "\n  ek = 25.0 (mV)",
      },
    },
    {
      id: "zero-time-constant",
      title: "Gating probability outside [0, 1]",
      description: "INITIAL block initializes gating variable m = 1.5 outside physical bounds (M9445)",
      category: "physics",
      code: "M9445",
      anchor: {
        fallbackRegex: /^BREAKPOINT\b/m,
        position: "before",
        snippet: "INITIAL {\n  m = 1.5\n}\n",
      },
    },
    {
      id: "unclosed-block",
      title: "Unassigned WRITE ion current in BREAKPOINT",
      description: "Declares USEION k WRITE ik in NEURON block without assigning ik in BREAKPOINT (M9444)",
      category: "topology",
      code: "M9444",
      anchor: {
        fallbackRegex: /\n\}\s*\nPARAMETER\b/,
        position: "before",
        snippet: "\n  USEION k READ ek WRITE ik",
      },
    },
  ],

  sbol: [
    {
      id: "dangling-instance-of",
      title: "Dangling SBOL instanceOf URI",
      description: "SubComponent sc_fault references nonexistent Component definition (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/sbol:Component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/sbol:Component>/,
        snippet:
          '    <sbol:hasFeature>\n      <sbol:SubComponent rdf:about="https://modelscript.org/sbol/ToggleCassette/sc_fault">\n        <sbol:displayId>sc_fault</sbol:displayId>\n        <sbol:instanceOf rdf:resource="https://modelscript.org/sbol/NonExistentPart"/>\n      </sbol:SubComponent>\n    </sbol:hasFeature>\n  ',
      },
    },
    {
      id: "invalid-so-role",
      title: "Invalid IUPAC characters in SBOL Sequence",
      description: "Sequence seq_bad contains invalid nucleotide characters X and Z (M9501)",
      category: "type",
      code: "M9501",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/rdf:RDF>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet:
          '  <sbol:Sequence rdf:about="https://modelscript.org/sbol/seq_bad">\n    <sbol:displayId>seq_bad</sbol:displayId>\n    <sbol:elements>ATGXZ123</sbol:elements>\n  </sbol:Sequence>\n',
      },
    },
    {
      id: "duplicate-display-id",
      title: "Duplicate SBOL displayId",
      description: "Reuses existing displayId ToggleCassette in sibling Component (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/rdf:RDF>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet:
          '  <sbol:Component rdf:about="https://modelscript.org/sbol/DupCassette">\n    <sbol:displayId>ToggleCassette</sbol:displayId>\n  </sbol:Component>\n',
      },
    },
    {
      id: "unclosed-sbol-tag",
      title: "CDS sequence length not divisible by 3",
      description: "Coding sequence BadCds references 4-nt sequence ATGG violating codon framing (M9503)",
      category: "physics",
      code: "M9503",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/rdf:RDF>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet:
          '  <sbol:Sequence rdf:about="https://modelscript.org/sbol/seq_bad_cds">\n    <sbol:displayId>seq_bad_cds</sbol:displayId>\n    <sbol:elements>ATGG</sbol:elements>\n  </sbol:Sequence>\n  <sbol:Component rdf:about="https://modelscript.org/sbol/BadCds">\n    <sbol:displayId>BadCds</sbol:displayId>\n    <sbol:role rdf:resource="http://identifiers.org/SO:0000316"/>\n    <sbol:hasSequence rdf:resource="https://modelscript.org/sbol/seq_bad_cds"/>\n  </sbol:Component>\n',
      },
    },
  ],

  bngl: [
    {
      id: "undeclared-molecule-type",
      title: "Seed species uses undeclared molecule type",
      description: "Seed species GhostLigand(b) is not declared in molecule types (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^end seed species\b/m,
        position: "before",
        snippet: "  GhostLigand(b)       100.0\n",
      },
    },
    {
      id: "undefined-rate-param",
      title: "Reaction rule references undefined rate",
      description: "Rule R_Fault references undeclared rate constant k_missing_rate (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^end reaction rules\b/m,
        position: "before",
        snippet: "  R_Fault: EGF(r) -> 0 k_missing_rate\n",
      },
    },
    {
      id: "negative-rate-constant",
      title: "Negative seed species concentration",
      description: "Seed species EGF(r) specifies negative initial concentration -50.0 (M9057)",
      category: "physics",
      code: "M9057",
      anchor: {
        fallbackRegex: /^end seed species\b/m,
        position: "before",
        snippet: "  EGF(r)               -50.0\n",
      },
    },
    {
      id: "unclosed-bngl-block",
      title: "Unclosed BNGL observables block",
      description: "Missing closing parenthesis and end observables terminator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^end model\b/m,
        position: "before",
        snippet: "begin observables\n  Molecules TotalEGFR EGFR(\n",
      },
    },
  ],

  sedml: [
    {
      id: "dangling-model-ref",
      title: "Task references nonexistent modelReference",
      description: "Task task_fault targets undefined model ID nonexistent_model (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfTasks>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfTasks>/,
        snippet:
          '    <task id="task_fault" modelReference="nonexistent_model" simulationReference="sim_timecourse"/>\n  ',
      },
    },
    {
      id: "inverted-timecourse",
      title: "Inverted simulation time bounds",
      description: "initialTime exceeds outputEndTime with negative step count (SEDML-TIME)",
      category: "physics",
      code: "SEDML-TIME",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfSimulations>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfSimulations>/,
        snippet:
          '    <uniformTimeCourse id="sim_bad_time" initialTime="100.0" outputStartTime="10.0" outputEndTime="5.0" numberOfSteps="-10">\n      <algorithm kisaoID="KISAO:0000019"/>\n    </uniformTimeCourse>\n  ',
      },
    },
    {
      id: "invalid-kisao-id",
      title: "Malformed KiSAO solver identifier",
      description: "Algorithm kisaoID does not conform to KISAO:NNNNNNN ontology CURIE (SEDML-KISAO)",
      category: "type",
      code: "SEDML-KISAO",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/listOfSimulations>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/listOfSimulations>/,
        snippet:
          '    <uniformTimeCourse id="sim_bad_alg" initialTime="0.0" outputStartTime="0.0" outputEndTime="10.0" numberOfSteps="50">\n      <algorithm kisaoID="KISAO:INVALID"/>\n    </uniformTimeCourse>\n  ',
      },
    },
    {
      id: "unclosed-sedml-tag",
      title: "Output report references undefined dataGenerator",
      description: "Report dataSet ds_fault targets nonexistent dataGenerator missing_dg (M9156)",
      category: "semantic",
      code: "M9156",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/sedML>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/sedML>/,
        snippet:
          '  <listOfOutputs>\n    <report id="rep_fault">\n      <listOfDataSets>\n        <dataSet id="ds_fault" dataReference="missing_dg"/>\n      </listOfDataSets>\n    </report>\n  </listOfOutputs>\n',
      },
    },
  ],

  pdb: [
    {
      id: "zero-occupancy",
      title: "Zero occupancy and negative B-factor",
      description: "ATOM record specifies 0.00 occupancy and non-physical negative temperature factor (PDB-OCC)",
      category: "physics",
      code: "PDB-OCC",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "ATOM      7  CA  GLY A   2      14.200  13.100   9.050  0.00 -5.00           C\n",
      },
    },
    {
      id: "invalid-element-symbol",
      title: "Unknown PDB chemical element symbol",
      description: "ATOM record column 77-78 contains invalid element symbol XZ (PDB-ELEM)",
      category: "semantic",
      code: "PDB-ELEM",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "ATOM      8  XX  ALA A   2      15.100  12.400   9.400  1.00 12.00          XZ\n",
      },
    },
    {
      id: "inverted-helix-range",
      title: "Steric atomic clash with backbone nitrogen",
      description: "Atom serial 9 overlaps ATOM 1 within 1.2 Angstrom van der Waals clash threshold (M9251)",
      category: "physics",
      code: "M9251",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "ATOM      9  N   ALA A   1      10.120  12.450   8.310  1.00 14.20           N\n",
      },
    },
    {
      id: "malformed-atom-record",
      title: "Unresolved CONECT atom serial",
      description: "CONECT record references nonexistent atom serial 999 (M9258)",
      category: "topology",
      code: "M9258",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "CONECT    1  999\n",
      },
    },
  ],

  genbank: [
    {
      id: "inverted-feature-coords",
      title: "Inverted CDS feature span",
      description: "Feature location 150..43 has start coordinate greater than end without complement() (GB-LOC)",
      category: "topology",
      code: "GB-LOC",
      anchor: {
        fallbackRegex: /^ORIGIN\b/m,
        position: "before",
        snippet: '     CDS             150..43\n                     /gene="inverted_orf"\n',
      },
    },
    {
      id: "out-of-bounds-feature",
      title: "Feature span exceeds LOCUS sequence length",
      description: "Terminator span 210..999 exceeds 180 bp sequence length (GB-BOUNDS)",
      category: "physics",
      code: "GB-BOUNDS",
      anchor: {
        fallbackRegex: /^ORIGIN\b/m,
        position: "before",
        snippet: '     terminator      210..999\n                     /label="overflow_term"\n',
      },
    },
    {
      id: "invalid-origin-base",
      title: "Invalid IUPAC base characters in ORIGIN",
      description: "ORIGIN sequence contains non-IUPAC digits and invalid symbols (GB-BASE)",
      category: "syntax",
      code: "GB-BASE",
      anchor: {
        fallbackRegex: /^\/\/\s*$/m,
        position: "before",
        snippet: "      181 atgcxz9999 nnn\n",
      },
    },
    {
      id: "unclosed-qualifier",
      title: "Unterminated GenBank qualifier string",
      description: "Qualifier /note string literal lacks closing quote (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^ORIGIN\b/m,
        position: "before",
        snippet: '     misc_feature    1..10\n                     /note="unterminated_string\n',
      },
    },
  ],

  gproms: [
    {
      id: "undeclared-var",
      title: "Undeclared variable in gPROMS equation",
      description: "Model equation references undeclared identifier U_missing (M9454)",
      category: "semantic",
      code: "M9454",
      anchor: {
        position: "after",
        snippet:
          "\nMODEL FaultEqModel\n  PARAMETER k_ok AS REAL DEFAULT 1.0 ;\n  VARIABLE X_val AS REAL ;\n  EQUATION\n    X_val = U_missing * 2.0 ;\nEND",
      },
    },
    {
      id: "negative-volume",
      title: "Invalid DECLARE TYPE bounds",
      description: "DECLARE TYPE BadReactorVol has inverted bounds 10.0 : 1.0 and default -5.0 (M9452)",
      category: "physics",
      code: "M9452",
      anchor: {
        position: "after",
        snippet: '\nDECLARE TYPE BadReactorVol = -5.0 : 10.0 : 1.0 UNIT = "m3" END',
      },
    },
    {
      id: "type-mismatch-default",
      title: "Variable references undeclared DECLARE TYPE",
      description: "Declares bad_var AS NonExistentVarType without matching DECLARE TYPE (M9451)",
      category: "type",
      code: "M9451",
      anchor: {
        position: "after",
        snippet: "\nMODEL FaultTypeModel\n  VARIABLE bad_var AS NonExistentVarType ;\nEND",
      },
    },
    {
      id: "missing-semicolon",
      title: "Inverted DISTRIBUTION_DOMAIN bounds",
      description: "Distribution domain Axial specifies lower bound 10.0 >= upper bound 2.0 (M9453)",
      category: "physics",
      code: "M9453",
      anchor: {
        position: "after",
        snippet:
          "\nMODEL FaultDomModel\n  DISTRIBUTION_DOMAIN Axial : 10.0 : 2.0\n    DISCRETIZATION_METHOD = [OCFEM, 3, 1] ;\n  VARIABLE C_val AS REAL ;\n  EQUATION C_val = 1.0 ;\nEND",
      },
    },
  ],

  phreeqc: [
    {
      id: "negative-molality",
      title: "Negative solute molality in SOLUTION",
      description: "Dissolved sodium concentration cannot be negative (PHREEQC-CONC)",
      category: "physics",
      code: "PHREEQC-CONC",
      anchor: {
        fallbackRegex: /^EQUILIBRIUM_PHASES\b/m,
        position: "before",
        snippet: "    Na        -1.25\n",
      },
    },
    {
      id: "unknown-phase",
      title: "Undefined mineral phase in EQUILIBRIUM_PHASES",
      description: "References thermodynamic phase UnobtaniumPhase absent from database (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "    UnobtaniumPhase   0.0   1.0\n",
      },
    },
    {
      id: "negative-phase-moles",
      title: "Negative initial phase amount",
      description: "Initial moles of Gypsum in EQUILIBRIUM_PHASES cannot be negative (M8105)",
      category: "physics",
      code: "M8105",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "    Gypsum    0.0  -5.0\n",
      },
    },
    {
      id: "unrecognized-keyword",
      title: "Malformed PHREEQC keyword block",
      description: "Unrecognized input block token triggers parse error (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "BROKEN_SOLUTION_BLOCK_SYNTAX ???\n",
      },
    },
  ],

  fortran: [
    {
      id: "undeclared-var",
      title: "Undeclared variable under implicit none",
      description: "Assigns to undeclared variable missing_temp (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*end\s+(?:program|subroutine|module)\b/im,
        position: "before",
        snippet: "  missing_temp = 999.0\n",
      },
    },
    {
      id: "mismatched-end-subroutine",
      title: "Mismatched end subroutine block",
      description: "Closing subroutine name MismatchedSub does not match aux_check (M4080)",
      category: "syntax",
      code: "M4080",
      anchor: {
        position: "after",
        snippet: "\nsubroutine aux_check()\nend subroutine MismatchedSub",
      },
    },
    {
      id: "unclosed-do-loop",
      title: "Unclosed DO construct",
      description: "DO loop without matching END DO terminator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^\s*end\s+(?:program|subroutine|module)\b/im,
        position: "before",
        snippet: "  do i = 1, 10\n",
      },
    },
  ],

  c: [
    {
      id: "unclosed-decl",
      title: "Constant division by zero",
      description: "Divides control output by constant zero in fault_div (M8402)",
      category: "physics",
      code: "M8402",
      anchor: {
        position: "after",
        snippet: "\nint fault_div(int x) { return x / 0; }",
      },
    },
    {
      id: "undeclared-symbol",
      title: "Reference to undeclared identifier",
      description: "Function body uses undeclared variable missing_gain (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\ndouble fault_eval(double x) { return x * missing_gain; }",
      },
    },
    {
      id: "type-mismatch-return",
      title: "Pointer-to-integer type mismatch",
      description: "Returns string literal from double-returning function (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: '\ndouble fault_type_mismatch(void) { return "bad_return"; }',
      },
    },
  ],

  opensim: [
    {
      id: "dangling-socket-frame",
      title: "Joint socket references missing body frame",
      description: "WeldJoint socket_parent_frame targets undeclared frame missing_scapula (OSIM-JOINT)",
      category: "topology",
      code: "OSIM-JOINT",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /PinJoint[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/JointSet>)/,
        snippet:
          '        <WeldJoint name="fault_weld">\n          <socket_parent_frame>missing_scapula</socket_parent_frame>\n          <socket_child_frame>humerus</socket_child_frame>\n        </WeldJoint>\n      ',
      },
    },
    {
      id: "negative-muscle-force",
      title: "Negative muscle max_isometric_force",
      description: "Thelen2003Muscle max_isometric_force must be strictly positive (OSIM-FORCE)",
      category: "physics",
      code: "OSIM-FORCE",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /Thelen2003Muscle[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/ForceSet>)/,
        snippet:
          '        <Thelen2003Muscle name="fault_triceps">\n          <max_isometric_force>-450.0</max_isometric_force>\n          <optimal_fiber_length>0.12</optimal_fiber_length>\n        </Thelen2003Muscle>\n      ',
      },
    },
    {
      id: "negative-body-mass",
      title: "Negative rigid body mass",
      description: "Body fault_hand declares non-physical negative mass -0.5 kg (OSIM-MASS)",
      category: "physics",
      code: "OSIM-MASS",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /humerus[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/BodySet>)/,
        snippet: '        <Body name="fault_hand"><mass>-0.5</mass></Body>\n      ',
      },
    },
    {
      id: "unclosed-osim-tag",
      title: "Duplicate OpenSim rigid body name",
      description: "Redeclares existing body humerus in BodySet (M9110)",
      category: "semantic",
      code: "M9110",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /humerus[\s\S]*<\/objects>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/objects>(?=\s*<\/BodySet>)/,
        snippet: '        <Body name="humerus"><mass>1.0</mass></Body>\n      ',
      },
    },
  ],

  "dicom-rt": [
    {
      id: "dangling-roi-reference",
      title: "Mismatched RTSTRUCT FrameOfReferenceUID",
      description: "structFrameOfReferenceUid does not match plan FrameOfReferenceUID (M9208)",
      category: "topology",
      code: "M9208",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "structFrameOfReferenceUid": "1.2.840.99999.INVALID_UID"',
      },
    },
    {
      id: "negative-beam-mu",
      title: "Zero energy and negative Monitor Units",
      description: "TREATMENT beam specifies 0.0 MeV energy and negative metersetMu -100.0 (M9209)",
      category: "physics",
      code: "M9209",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "beams": [{ "beamNumber": 2, "name": "FAULT_BEAM", "energyMeV": 0.0, "metersetMu": -100.0 }]',
      },
    },
    {
      id: "fractionation-type-mismatch",
      title: "Unclosed CLOSED_PLANAR ROI contour",
      description: "Structure Rectum_Fault CLOSED_PLANAR contour has fewer than 3 vertices (M9207)",
      category: "topology",
      code: "M9207",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet:
          ',\n  "structures": [{ "roiNumber": 4, "name": "Rectum_Fault", "interpretedType": "ORGAN", "contours": [{ "z": 0.0, "geometricType": "CLOSED_PLANAR", "points": [[0.0, 0.0]] }] }]',
      },
    },
    {
      id: "malformed-json",
      title: "Unclosed DICOM-RT JSON array",
      description: "Missing closing bracket in DICOM-RT JSON payload (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "BrokenTag": [1, 2',
      },
    },
  ],

  cellml: [
    {
      id: "undefined-units-ref",
      title: "Variable references undefined CellML units",
      description: "Variable g_Na references undeclared units nonexistent_siemens (M9302)",
      category: "semantic",
      code: "M9302",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/component>/,
        snippet: '    <variable name="g_Na" units="nonexistent_siemens" initial_value="120.0"/>\n  ',
      },
    },
    {
      id: "invalid-interface-type",
      title: "Unresolved CellML connection member",
      description: "Connection references nonexistent component missing_comp and variable V_missing (M9307)",
      category: "topology",
      code: "M9307",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/model>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/model>/,
        snippet:
          '  <connection>\n    <map_components component_1="membrane" component_2="missing_comp"/>\n    <map_variables variable_1="V" variable_2="V_missing"/>\n  </connection>\n',
      },
    },
    {
      id: "negative-capacitance",
      title: "Duplicate CellML variable declaration",
      description: "Redeclares variable V inside membrane component (M9310)",
      category: "semantic",
      code: "M9310",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/component>/,
        snippet: '    <variable name="V" units="mV" initial_value="-75.0"/>\n  ',
      },
    },
    {
      id: "unclosed-cellml-tag",
      title: "Undeclared variable in CellML Content MathML",
      description: "Equation <ci> references undeclared identifier undeclared_math_var (M9309)",
      category: "semantic",
      code: "M9309",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/component>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/component>/,
        snippet:
          '    <math xmlns="http://www.w3.org/1998/Math/MathML">\n      <apply><eq/><ci>V</ci><ci>undeclared_math_var</ci></apply>\n    </math>\n  ',
      },
    },
  ],

  febio: [
    {
      id: "negative-density",
      title: "Negative hyperelastic tissue density",
      description: "Material InvalidTissue defines non-physical negative density (FEB-DENS)",
      category: "physics",
      code: "FEB-DENS",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/Material>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Material>/,
        snippet:
          '    <material id="2" name="InvalidTissue" type="Mooney-Rivlin">\n      <density>-1050.0</density>\n      <c1>10.0e3</c1>\n    </material>\n  ',
      },
    },
    {
      id: "duplicate-material-id",
      title: "Duplicate FEBio material id",
      description: "Reuses existing material id='1' in <Material> section (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/Material>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/Material>/,
        snippet:
          '    <material id="1" name="DuplicateMat" type="neo-Hookean">\n      <density>1000.0</density>\n    </material>\n  ',
      },
    },
    {
      id: "negative-timestep",
      title: "Negative FEBio solver step_size",
      description: "Control step_size must be strictly positive (M9406)",
      category: "physics",
      code: "M9406",
      anchor: {
        fallbackRegex: /<step_size>/,
        position: "before",
        snippet: "<step_size>-0.05</step_size>\n    ",
      },
    },
    {
      id: "unclosed-febio-tag",
      title: "SolidDomain references undefined material ID",
      description: "SolidDomain fault_domain references undeclared material NonExistentMat_999 (M9407)",
      category: "semantic",
      code: "M9407",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/febio_spec>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/febio_spec>/,
        snippet: '  <MeshDomains>\n    <SolidDomain name="fault_domain" mat="NonExistentMat_999"/>\n  </MeshDomains>\n',
      },
    },
  ],

  nifti: [
    {
      id: "mismatched-header-size",
      title: "Non-unit NIfTI qform quaternion norm",
      description: "Quaternion parameters b^2 + c^2 + d^2 = 3.0 > 1.0 violate unit sphere constraint (M9504)",
      category: "physics",
      code: "M9504",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "quatern_b": 1.0,\n  "quatern_c": 1.0,\n  "quatern_d": 1.0',
      },
    },
    {
      id: "negative-voxel-dim",
      title: "Non-positive voxel spacing in pixdim",
      description: "Voxel grid spacing contains negative and zero spatial extents (M9502)",
      category: "physics",
      code: "M9502",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "pixdim": [1.0, -1.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]',
      },
    },
    {
      id: "invalid-datatype-code",
      title: "Unsupported NIfTI datatype code",
      description: "Datatype code 9999 does not map to any NIfTI-1 voxel encoding (M9507)",
      category: "type",
      code: "M9507",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "datatype": 9999',
      },
    },
    {
      id: "malformed-json",
      title: "Unclosed NIfTI JSON sform array",
      description: "Truncated affine matrix array inside NIfTI sidecar (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "broken_sform": [1.0, 0.0',
      },
    },
  ],

  topas: [
    {
      id: "dangling-parent-comp",
      title: "Geometry references nonexistent Parent",
      description: "FaultBox specifies Parent = NonExistentVolume (TOPAS-PARENT)",
      category: "topology",
      code: "TOPAS-PARENT",
      anchor: {
        position: "after",
        snippet: '\ns:Ge/FaultBox/Type = "TsBox"\ns:Ge/FaultBox/Parent = "NonExistentVolume"',
      },
    },
    {
      id: "negative-beam-energy",
      title: "Negative proton beam kinetic energy",
      description: "BeamEnergy -150.0 MeV violates physical positivity (TOPAS-ENERGY)",
      category: "physics",
      code: "TOPAS-ENERGY",
      anchor: {
        position: "after",
        snippet: "\nd:So/ProtonBeam/BeamEnergy = -150.0 MeV",
      },
    },
    {
      id: "type-prefix-mismatch",
      title: "TOPAS i: integer prefix type mismatch",
      description: "Assigns string literal to integer-typed TOPAS parameter i:Ge/... (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: '\ni:Ge/WaterPhantom/HLX = "not_an_integer"',
      },
    },
    {
      id: "malformed-param-syntax",
      title: "Missing TOPAS parameter value",
      description: "Parameter assignment omits right-hand value and unit (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nd:Ge/BrokenVolume/HLZ =",
      },
    },
  ],

  "three-mf": [
    {
      id: "dangling-vertex-index",
      title: "Triangle references out-of-range vertex",
      description: "Triangle v3='99' exceeds the 4-vertex mesh table (3MF-MESH)",
      category: "topology",
      code: "3MF-MESH",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/triangles>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/triangles>/,
        snippet: '          <triangle v1="0" v2="1" v3="99"/>\n        ',
      },
    },
    {
      id: "degenerate-triangle",
      title: "Degenerate zero-area triangle",
      description: "Triangle repeats vertex index v1=v2='1' collapsing face area (3MF-DEGEN)",
      category: "physics",
      code: "3MF-DEGEN",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/triangles>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/triangles>/,
        snippet: '          <triangle v1="1" v2="1" v3="2"/>\n        ',
      },
    },
    {
      id: "dangling-build-object",
      title: "Build item references missing objectid",
      description: "Build item references nonexistent resource objectid='999' (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/build>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/build>/,
        snippet: '<item objectid="999"/>',
      },
    },
    {
      id: "unclosed-3mf-tag",
      title: "Duplicate 3MF object ID in resources",
      description: "Redeclares resource object id='2' inside <resources> (M9710)",
      category: "semantic",
      code: "M9710",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/resources>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/resources>/,
        snippet: '    <object id="2" name="DuplicateGuide" type="model"/>\n  ',
      },
    },
  ],

  igtl: [
    {
      id: "dangling-parent-frame",
      title: "Disconnected OpenIGTLink coordinate transform",
      description: "Server transform ProbeTipToWorld has no connected path in transform graph (M9803)",
      category: "topology",
      code: "M9803",
      anchor: {
        position: "after",
        snippet:
          '\n<Transform From="ProbeTip" To="MissingTrackerFrame" Matrix="1 0 0 0  0 1 0 0  0 0 1 0  0 0 0 1"/>\n<PlusOpenIGTLinkServer Id="NavServer" ListeningPort="18944"><Transform Name="ProbeTipToWorld"/></PlusOpenIGTLinkServer>',
      },
    },
    {
      id: "non-orthonormal-matrix",
      title: "Singular non-orthonormal SE(3) transform",
      description: "4x4 homogeneous transform has zero determinant and invalid bottom row (M9801)",
      category: "physics",
      code: "M9801",
      anchor: {
        position: "after",
        snippet: '\n<Transform From="FaultProbe" To="TrackerBase" Matrix="2 0 0 0  0 0 0 0  0 0 1 0  0 0 0 0"/>',
      },
    },
    {
      id: "negative-timestamp",
      title: "Negative tracker device AcquisitionRate",
      description: "Tracker device AcquisitionRate -30 Hz must be strictly positive (M9806)",
      category: "physics",
      code: "M9806",
      anchor: {
        position: "after",
        snippet: '\n<Device Id="OpticalTrackerFault" Type="Polaris" AcquisitionRate="-30"/>',
      },
    },
    {
      id: "malformed-json",
      title: "Unclosed OpenIGTLink message object",
      description: "Truncated JSON object inside OpenIGTLink session descriptor (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\n\}\s*$/,
        position: "before",
        snippet: ',\n  "brokenPacket": { "type": "STATUS"',
      },
    },
  ],

  acsl: [
    {
      id: "undeclared-var",
      title: "Undeclared variable in DERIVATIVE block",
      description: "References undeclared forcing variable unknown_forcing (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*TERMT\b/m,
        position: "before",
        snippet: "      f_ext = unknown_forcing * sin(t)\n",
      },
    },
    {
      id: "negative-time-constant",
      title: "Uninitialized INTEG integrator state",
      description: "First-order integrator y_uninit = INTEG(acc) omits mandatory initial condition (ACSL4001)",
      category: "physics",
      code: "ACSL4001",
      anchor: {
        fallbackRegex: /^\s*END\s*\n\s*TERMT\b/m,
        position: "before",
        snippet: "      y_uninit = INTEG(acc)\n",
      },
    },
    {
      id: "duplicate-constant",
      title: "Duplicate CONSTANT declaration",
      description: "Redeclares natural frequency CONSTANT wn in INITIAL section (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        fallbackRegex: /^\s*x_init\b/m,
        position: "before",
        snippet: "    CONSTANT wn = -4.0\n",
      },
    },
    {
      id: "unclosed-subroutine",
      title: "Unclosed ACSL subroutine header",
      description: "Missing closing parenthesis in SUBROUTINE declaration (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nSUBROUTINE broken_proc(x",
      },
    },
  ],

  csmp: [
    {
      id: "undeclared-input",
      title: "Undeclared variable in CSMP SORT block",
      description: "References undeclared signal MISSING_REF in dynamics (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^TIMER\b/m,
        position: "before",
        snippet: "  ERR_SIG = MISSING_REF - X\n",
      },
    },
    {
      id: "negative-timestep",
      title: "Negative integration step DELT",
      description: "CSMP TIMER integration step DELT must be strictly positive (CSMP-TIMESTEP)",
      category: "physics",
      code: "CSMP-TIMESTEP",
      anchor: {
        fallbackRegex: /^METHOD\b/m,
        position: "before",
        snippet: "TIMER FINTIM = 5.0, DELT = -0.01, OUTDEL = 0.1\n",
      },
    },
    {
      id: "unknown-method",
      title: "Unknown CSMP integration method",
      description: "Integration METHOD UNKNOWN_SOLVER is not a supported CSMP solver (CSMP-METHOD)",
      category: "semantic",
      code: "CSMP-METHOD",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "METHOD UNKNOWN_SOLVER\n",
      },
    },
    {
      id: "malformed-integrator",
      title: "Unclosed INTGRL function call",
      description: "INTGRL block omits integrand argument and closing parenthesis (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^TIMER\b/m,
        position: "before",
        snippet: "  X_BROKEN = INTGRL(X0,\n",
      },
    },
  ],

  dynamo: [
    {
      id: "undeclared-level",
      title: "Undeclared DYNAMO level variable",
      description: "Auxiliary equation references undeclared level GHOST_LEVEL.K (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^SPEC\b/m,
        position: "before",
        snippet: "A FAULT.K=GHOST_LEVEL.K/CAP\n",
      },
    },
    {
      id: "invalid-subscript",
      title: "Invalid time-postscript on level LHS",
      description: "Level equation assigns to past time .J instead of .K (DYNAMO-TIME)",
      category: "type",
      code: "DYNAMO-TIME",
      anchor: {
        fallbackRegex: /^SPEC\b/m,
        position: "before",
        snippet: "L BAD_SUB.J=BAD_SUB.K+DT*BIRTH.KL\n",
      },
    },
    {
      id: "negative-dt",
      title: "Negative DYNAMO integration interval DT",
      description: "SPEC DT=-0.5 causes backward time integration instability (DYNAMO-DT)",
      category: "physics",
      code: "DYNAMO-DT",
      anchor: {
        position: "after",
        snippet: "\nSPEC DT=-0.5/LENGTH=50/PLTPER=1",
      },
    },
    {
      id: "malformed-equation",
      title: "Incomplete DYNAMO auxiliary equation",
      description: "Auxiliary equation A BROKEN.K= lacks right-hand expression (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nA BROKEN.K=",
      },
    },
  ],

  esl: [
    {
      id: "undeclared-var",
      title: "Undeclared variable in ESL DYNAMIC block",
      description: "References undeclared aerodynamic drag coefficient missing_cd (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*END MODEL\b/m,
        position: "before",
        snippet: "    drag = missing_cd * v;\n",
      },
    },
    {
      id: "type-mismatch",
      title: "Duplicate variable declaration in ESL MODEL",
      description: "Redeclares state variable h as INTEGER inside MODEL Bouncer (ESL2001)",
      category: "type",
      code: "ESL2001",
      anchor: {
        fallbackRegex: /^\s*INITIAL\b/m,
        position: "before",
        snippet: "    INTEGER: h;\n",
      },
    },
    {
      id: "missing-end-if",
      title: "Missing END_IF in ESL discontinuity",
      description: "Conditional reset statement omits closing END_IF keyword (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^\s*END MODEL\b/m,
        position: "before",
        snippet: "    IF h < 0.0 THEN h := 0.0;\n",
      },
    },
    {
      id: "mismatched-end-model",
      title: "Mismatched END MODEL identifier",
      description: "Closing model name GhostModel does not match Bouncer (M2005)",
      category: "syntax",
      code: "M2005",
      anchor: {
        position: "after",
        snippet: "\nEND MODEL GhostModel",
      },
    },
  ],

  gpss: [
    {
      id: "unpaired-seize-release",
      title: "Unpaired SEIZE without RELEASE",
      description: "Transaction seizes GHOST_DRILL without a matching RELEASE block (GPSS-FACILITY)",
      category: "topology",
      code: "GPSS-FACILITY",
      anchor: {
        fallbackRegex: /^\s*TERMINATE\b/m,
        position: "before",
        snippet: "       SEIZE    GHOST_DRILL\n",
      },
    },
    {
      id: "negative-advance-mean",
      title: "Negative GPSS ADVANCE service time",
      description: "ADVANCE mean duration -12 cannot be negative (GPSS-TIME)",
      category: "physics",
      code: "GPSS-TIME",
      anchor: {
        fallbackRegex: /^\s*TERMINATE\b/m,
        position: "before",
        snippet: "       ADVANCE  -12,4\n",
      },
    },
    {
      id: "depart-unknown-queue",
      title: "DEPART references undeclared queue",
      description: "Transaction departs UNDECLARED_Q without matching QUEUE entry (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^\s*TERMINATE\b/m,
        position: "before",
        snippet: "       DEPART   UNDECLARED_Q\n",
      },
    },
    {
      id: "missing-operand",
      title: "Invalid GPSS GENERATE spread exceeding mean",
      description: "GENERATE 5,10 specifies spread 10 > mean interarrival 5 (GPSS5001)",
      category: "physics",
      code: "GPSS5001",
      anchor: {
        position: "after",
        snippet: "\n       GENERATE 5,10",
      },
    },
  ],

  simscript: [
    {
      id: "undeclared-resource",
      title: "REQUEST on undeclared SIMSCRIPT resource",
      description: "Requests resource MISSING_CRANE not listed in PREAMBLE RESOURCES (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^\s*START SIMULATION\b/m,
        position: "before",
        snippet: "  REQUEST 1 OF MISSING_CRANE(1)\n",
      },
    },
    {
      id: "undeclared-process",
      title: "ACTIVATE undeclared process",
      description: "Activates PHANTOM_TUG not declared in PREAMBLE PROCESSES (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*START SIMULATION\b/m,
        position: "before",
        snippet: "  ACTIVATE A PHANTOM_TUG NOW\n",
      },
    },
    {
      id: "negative-resource-units",
      title: "Negative resource capacity U.BERTH",
      description: "Resource capacity U.BERTH(1) cannot be negative (SIM-RES)",
      category: "physics",
      code: "SIM-RES",
      anchor: {
        fallbackRegex: /^\s*START SIMULATION\b/m,
        position: "before",
        snippet: "  LET U.BERTH(1) = -3\n",
      },
    },
    {
      id: "unclosed-routine",
      title: "Invalid SIMSCRIPT routine statement syntax",
      description: "ROUTINE BROKEN_RTN contains unrecognized statement BAD_SYNTAX_CARD (SIMS1001)",
      category: "syntax",
      code: "SIMS1001",
      anchor: {
        position: "after",
        snippet: "\nROUTINE BROKEN_RTN\n  BAD_SYNTAX_CARD",
      },
    },
  ],

  slam: [
    {
      id: "undeclared-state-index",
      title: "Out-of-range SLAM continuous state index",
      description: "Differential equation DD(99) exceeds CONTINUOUS state count 2 (SLAM-STATE)",
      category: "semantic",
      code: "SLAM-STATE",
      anchor: {
        fallbackRegex: /^NETWORK;/m,
        position: "before",
        snippet: "DD(99) = -0.5 * SS(99);\n",
      },
    },
    {
      id: "negative-queue-capacity",
      title: "Negative SLAM QUEUE initial/max capacity",
      description: "NETWORK QUEUE(2) specifies negative initial count and capacity (SLAM-QUEUE)",
      category: "physics",
      code: "SLAM-QUEUE",
      anchor: {
        fallbackRegex: /^\s*FIN;/m,
        position: "before",
        snippet: "  QUEUE(2), -5, -1;\n",
      },
    },
    {
      id: "negative-step-size",
      title: "Negative CONTINUOUS integration step",
      description: "Minimum step size DTMIN=-0.01 must be strictly positive (SLAM-DT)",
      category: "physics",
      code: "SLAM-DT",
      anchor: {
        fallbackRegex: /^INTLC,/m,
        position: "before",
        snippet: "CONTINUOUS, 2, 1, -0.01, 0.1, 0.1;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "AWAIT references undeclared SLAM resource",
      description: "NETWORK AWAIT(1) node references undeclared resource MISSING_RES (SLAM2001)",
      category: "semantic",
      code: "SLAM2001",
      anchor: {
        fallbackRegex: /^ENDNETWORK;/m,
        position: "before",
        snippet: "  AWAIT(1), MISSING_RES;\n",
      },
    },
  ],

  vhdl: [
    {
      id: "undeclared-signal",
      title: "Undeclared VHDL signal reference",
      description: "Concurrent assignment reads undeclared signal missing_carry_in (VHDL2002)",
      category: "semantic",
      code: "VHDL2002",
      anchor: {
        fallbackRegex: /^end architecture\b/m,
        position: "before",
        snippet: "  sum <= missing_carry_in xor a;\n",
      },
    },
    {
      id: "port-direction-violation",
      title: "Input port driven inside architecture",
      description: "Drives IN-mode port 'a' in concurrent signal assignment (VHDL3001)",
      category: "type",
      code: "VHDL3001",
      anchor: {
        fallbackRegex: /^end architecture\b/m,
        position: "before",
        snippet: "  a <= b and cin;\n",
      },
    },
    {
      id: "duplicate-port-decl",
      title: "Duplicate entity port declaration",
      description: "Redeclares output port 'sum' in FullAdder port list (VHDL2001)",
      category: "semantic",
      code: "VHDL2001",
      anchor: {
        fallbackRegex: /^\s*\);\s*\nend entity/m,
        position: "before",
        snippet: ";\n    sum  : out std_logic",
      },
    },
    {
      id: "mismatched-end-arch",
      title: "Mismatched architecture end identifier",
      description: "Closing identifier wrong_name mismatches architecture bad on missing entity (VHDL1002)",
      category: "syntax",
      code: "VHDL1002",
      anchor: {
        position: "after",
        snippet: "\narchitecture bad of MissingEntity is\nbegin\nend architecture wrong_name;",
      },
    },
  ],

  verilog: [
    {
      id: "undeclared-net",
      title: "Undeclared Verilog net identifier",
      description: "Continuous assignment references undeclared net missing_bus_bit (VLOG2003)",
      category: "semantic",
      code: "VLOG2003",
      anchor: {
        fallbackRegex: /^endmodule\b/m,
        position: "before",
        snippet: "  wire fault_net;\n  assign fault_net = missing_bus_bit;\n",
      },
    },
    {
      id: "width-mismatch",
      title: "Bit-vector width truncation (2-bit <= 8-bit)",
      description: "Assigns 8-bit bus 'DI' to 2-bit wire narrow_fault causing silent MSB truncation (VLOG5006)",
      category: "type",
      code: "VLOG5006",
      anchor: {
        fallbackRegex: /^endmodule\b/m,
        position: "before",
        snippet: "  wire [1:0] narrow_fault;\n  assign narrow_fault = DI;\n",
      },
    },
    {
      id: "blocking-in-sequential",
      title: "Blocking assignment in clocked always block",
      description: "Uses blocking '=' instead of non-blocking '<=' inside posedge clk block (VLOG3001)",
      category: "semantic",
      code: "VLOG3001",
      anchor: {
        fallbackRegex: /^endmodule\b/m,
        position: "before",
        snippet: "  reg [7:0] fault_reg;\n  always @(posedge clk) fault_reg = DI;\n",
      },
    },
    {
      id: "unclosed-module",
      title: "Unclosed Verilog module header",
      description: "Submodule port list is missing closing parenthesis and endmodule (VLOG1001)",
      category: "syntax",
      code: "VLOG1001",
      anchor: {
        position: "after",
        snippet: "\nmodule broken_sub(input wire x",
      },
    },
  ],

  lustre: [
    {
      id: "undeclared-stream",
      title: "Undeclared Lustre dataflow stream",
      description: "References undeclared input stream missing_sensor in node equation (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  y = missing_sensor + dt;\n",
      },
    },
    {
      id: "clock-mismatch",
      title: "Lustre clock-calculus mismatch",
      description: "Combines base-clock stream y with sampled stream ys (on tick) without merge (LUSTRE-CLK)",
      category: "type",
      code: "LUSTRE-CLK",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  ys = y + ys;\n",
      },
    },
    {
      id: "combinatorial-cycle",
      title: "Instantaneous algebraic dependency cycle",
      description: "Defines y instantaneously in terms of y without pre() delay (LUSTRE-CYCLE)",
      category: "topology",
      code: "LUSTRE-CYCLE",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  y = y + 1.0;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "Missing semicolon in Lustre equation",
      description: "Equation before tel lacks terminating semicolon (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  broken_eq = u * 2.0\n",
      },
    },
  ],

  esterel: [
    {
      id: "undeclared-signal",
      title: "Emit undeclared Esterel signal",
      description: "Emits pure signal GHOST_OUT not declared in module interface (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^each R\b/m,
        position: "before",
        snippet: ";\n  emit GHOST_OUT\n",
      },
    },
    {
      id: "emit-input-signal",
      title: "Emitting read-only input signal",
      description: "Attempts to emit input signal A inside ABRO body (EST-DIR)",
      category: "type",
      code: "EST-DIR",
      anchor: {
        fallbackRegex: /^each R\b/m,
        position: "before",
        snippet: ";\n  emit A\n",
      },
    },
    {
      id: "instantaneous-loop",
      title: "Instantaneous non-halting Esterel loop",
      description: "Loop body executes 'nothing' with zero pause/await ticks (EST-CAUSAL)",
      category: "topology",
      code: "EST-CAUSAL",
      anchor: {
        fallbackRegex: /^end module\b/m,
        position: "before",
        snippet: "loop nothing end loop;\n",
      },
    },
    {
      id: "unclosed-parallel",
      title: "Unclosed Esterel parallel operator",
      description: "Parallel composition '[ await A ||' is missing right branch and ']' (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nmodule BROKEN: [ await A ||",
      },
    },
  ],

  sdl: [
    {
      id: "undeclared-signal",
      title: "Input transition on undeclared SDL signal",
      description: "Process Watchdog awaits UnknownSignal not declared in SYSTEM (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*ENDPROCESS\b/m,
        position: "before",
        snippet: "        INPUT UnknownSignal;\n          NEXTSTATE Armed;\n",
      },
    },
    {
      id: "undefined-nextstate",
      title: "Transition to undefined SDL state",
      description: "NEXTSTATE NonExistentState targets a state not defined in Watchdog (SDL-STATE)",
      category: "topology",
      code: "SDL-STATE",
      anchor: {
        fallbackRegex: /^\s*ENDPROCESS\b/m,
        position: "before",
        snippet: "        INPUT Kick;\n          NEXTSTATE NonExistentState;\n",
      },
    },
    {
      id: "type-mismatch-task",
      title: "Boolean assigned to Integer DCL variable",
      description: "TASK assigns Boolean True to Integer variable misses (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        fallbackRegex: /^\s*ENDPROCESS\b/m,
        position: "before",
        snippet: "          TASK misses := True;\n",
      },
    },
    {
      id: "unclosed-process",
      title: "Unclosed SDL PROCESS block",
      description: "PROCESS BrokenProc omits ENDPROCESS terminator (M2005)",
      category: "syntax",
      code: "M2005",
      anchor: {
        position: "after",
        snippet: "\nPROCESS BrokenProc;\n  START;",
      },
    },
  ],

  edif: [
    {
      id: "dangling-instance-ref",
      title: "EDIF net references missing instance",
      description: "Net N_FAULT joins port on undeclared instance U_MISSING (EDIF3004)",
      category: "topology",
      code: "EDIF3004",
      anchor: {
        cstNodeTypes: ["Contents"],
        occurrence: "first",
        position: "after-open",
        fallbackRegex: /\(contents\b/,
        snippet: "\n          (net N_FAULT (joined (portRef VIN) (portRef A (instanceRef U_MISSING))))",
      },
    },
    {
      id: "dangling-cell-ref",
      title: "Instance references missing cellRef",
      description: "Instance U_BAD instantiates nonexistent cell NONEXISTENT_CELL (EDIF3002)",
      category: "semantic",
      code: "EDIF3002",
      anchor: {
        cstNodeTypes: ["Instance"],
        occurrence: "first",
        position: "before",
        fallbackRegex: /\(instance\b/,
        snippet: "(instance U_BAD (viewRef PRIM (cellRef NONEXISTENT_CELL)))\n          ",
      },
    },
    {
      id: "duplicate-net-name",
      title: "Duplicate EDIF net identifier",
      description: "Redeclares net N_IN inside TOP_RC NETLIST view (EDIF2004)",
      category: "semantic",
      code: "EDIF2004",
      anchor: {
        cstNodeTypes: ["Net"],
        occurrence: "first",
        position: "before",
        fallbackRegex: /\(net\b/,
        snippet: "(net N_IN (joined (portRef VOUT)))\n          ",
      },
    },
    {
      id: "unbalanced-edif-paren",
      title: "Unbalanced EDIF S-expression parentheses",
      description: "Trailing EDIF form lacks closing parentheses (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n(edif BrokenCell (edifVersion 2 0 0)",
      },
    },
  ],

  gdsii: [
    {
      id: "unclosed-polygon-xy",
      title: "Unclosed GDSII BOUNDARY polygon",
      description: "BOUNDARY XY vertex list start and end coordinates do not match (GDS-POLY)",
      category: "topology",
      code: "GDS-POLY",
      anchor: {
        fallbackRegex: /^ENDSTR\b/m,
        position: "before",
        snippet: "  BOUNDARY\n  LAYER 5\n  DATATYPE 0\n  XY 0: 0  500: 0  500: 250  100: 250\n  ENDEL\n",
      },
    },
    {
      id: "invalid-layer-number",
      title: "Negative GDSII layer index",
      description: "GDSII LAYER index -99 is outside valid 0..65535 stream range (GDS-LAYER)",
      category: "physics",
      code: "GDS-LAYER",
      anchor: {
        fallbackRegex: /^ENDSTR\b/m,
        position: "before",
        snippet: "  BOUNDARY\n  LAYER -99\n  DATATYPE 0\n  XY 0: 0  100: 0  100: 100  0: 0\n  ENDEL\n",
      },
    },
    {
      id: "dangling-sref",
      title: "SREF references missing structure",
      description: "Structure reference targets undeclared cell MISSING_SUBCELL (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^ENDSTR\b/m,
        position: "before",
        snippet: "  SREF\n  SNAME MISSING_SUBCELL\n  XY 0: 0\n  ENDEL\n",
      },
    },
    {
      id: "missing-endel",
      title: "Unclosed GDSII structure missing ENDEL/ENDSTR",
      description: "BOUNDARY element omits XY coordinates, ENDEL, and ENDSTR (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^ENDLIB\b/m,
        position: "before",
        snippet: "BGNSTR\nSTRNAME BROKEN_CELL\n  BOUNDARY\n  LAYER 1\n",
      },
    },
  ],

  cif: [
    {
      id: "dangling-symbol-call",
      title: "CIF Call references undefined symbol",
      description: "Call C 999 invokes symbol number not defined via DS (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^E\s*$/m,
        position: "before",
        snippet: "C 999 T 500 500;\n",
      },
    },
    {
      id: "negative-box-dim",
      title: "Negative CIF box width",
      description: "Box primitive specifies non-physical negative length -200 (CIF-GEOM)",
      category: "physics",
      code: "CIF-GEOM",
      anchor: {
        fallbackRegex: /^DF;\s*$/m,
        position: "before",
        snippet: "  B -200 100 0 0;\n",
      },
    },
    {
      id: "zero-scale-denom",
      title: "Zero denominator in CIF symbol scaling",
      description: "DS 2 10/0 divides database units by zero denominator (CIF-SCALE)",
      category: "physics",
      code: "CIF-SCALE",
      anchor: {
        fallbackRegex: /^E\s*$/m,
        position: "before",
        snippet: "DS 2 10/0;\nDF;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "Missing CIF command semicolon",
      description: "CIF Call statement omits required semicolon terminator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^E\s*$/m,
        position: "before",
        snippet: "C 1 T 100 100\n",
      },
    },
  ],

  gerber: [
    {
      id: "undefined-aperture",
      title: "Selects undefined Gerber aperture D99",
      description: "Aperture code D99 was never defined via %ADD99...*% (GBR-APER)",
      category: "semantic",
      code: "GBR-APER",
      anchor: {
        fallbackRegex: /^M02\*\s*$/m,
        position: "before",
        snippet: "D99*\nX15000000Y15000000D03*\n",
      },
    },
    {
      id: "negative-aperture-dim",
      title: "Negative Gerber aperture diameter",
      description: "Circle aperture %ADD12C,-0.2500*% specifies negative diameter (GBR-DIM)",
      category: "physics",
      code: "GBR-DIM",
      anchor: {
        fallbackRegex: /^G04\b/m,
        position: "before",
        snippet: "%ADD12C,-0.2500*%\n",
      },
    },
    {
      id: "missing-block-asterisk",
      title: "Missing Gerber block delimiter '*'",
      description: "Coordinate flash command omits end-of-block asterisk (GBR-SYNTAX)",
      category: "syntax",
      code: "GBR-SYNTAX",
      anchor: {
        fallbackRegex: /^M02\*\s*$/m,
        position: "before",
        snippet: "X10000000Y10000000D03\n",
      },
    },
    {
      id: "unclosed-extended-param",
      title: "Unclosed Gerber extended parameter '%'",
      description: "Aperture macro definition omits closing '%' delimiter (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^M02\*\s*$/m,
        position: "before",
        snippet: "%ADD13C,0.5000*\n",
      },
    },
  ],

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
