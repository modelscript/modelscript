// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * Bio, systems biology, pharmacology, and chemistry fault catalogs.
 */
export const BIO_CHEMISTRY_FAULTS: Record<string, readonly FaultDefinition[]> = {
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
      id: "thread-drift",
      title: "@thread cross-file parameter drift",
      description: "Injects an undeclared parameter override V_thread_missing in @thread alignment (M9422)",
      category: "digital-thread",
      code: "M9422",
      anchor: {
        fallbackRegex: /^OUTPUT:/m,
        position: "before",
        snippet: "; @thread: V <-> PKModel::Compartment.Volume_L\nV_override = -5.0 * V_thread_missing\n",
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
};
