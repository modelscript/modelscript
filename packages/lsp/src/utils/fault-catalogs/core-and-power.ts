// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Multi-fault catalog entries for Core Systems Engineering, Power Systems,
 * Electronics, and RF/Optical languages (43 slugs).
 */
export const CORE_AND_POWER_FAULTS: Record<string, readonly FaultDefinition[]> = {
  // ── Core & Systems Engineering (11) ─────────────────────────────────────────

  modelscript: [
    {
      id: "undeclared-var",
      title: "Undeclared variable in equation",
      description: "Introduces an undefined identifier in the equation section (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "after-open",
        fallbackRegex: /\bequation\b/,
        snippet: "\n  unknown_torque = 12.5;",
      },
    },
    {
      id: "type-mismatch-binding",
      title: "Type mismatch in parameter binding",
      description: "Assigns a String value to a Real parameter (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /\bequation\b/,
        snippet: '  parameter Real K_fault = "invalid_gain";\n',
      },
    },
    {
      id: "duplicate-element",
      title: "Duplicate variable declaration",
      description: "Declares an already existing state variable in the same scope (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /\bequation\b/,
        snippet: '  Real omega "Duplicate shaft velocity";\n',
      },
    },
    {
      id: "mismatched-end",
      title: "Mismatched end identifier",
      description: "Model end name does not match the model header (M2005)",
      category: "syntax",
      code: "M2005",
      anchor: {
        cstNodeTypes: ["class_definition", "model_definition"],
        occurrence: "first",
        position: "replace-match",
        replacePattern: /\bend\s+([A-Za-z_]\w*)\s*;(?=\s*$)/,
        fallbackRegex: /\bend\s+([A-Za-z_]\w*)\s*;(?=\s*$)/,
        snippet: "end MismatchedBlockName;",
      },
    },
  ],

  modelica: [
    {
      id: "overconstrained-dae",
      title: "Over-constrained DAE equation",
      description: "Pins shoulder joint angle twice, triggering Pantelides structural singularity (M7101)",
      category: "physics",
      code: "M7101",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "after-open",
        fallbackRegex: /\bequation\b(?![\s\S]*\bequation\b)/,
        snippet: "\n  shoulderJoint.phi = 0.5;\n  shoulderJoint.phi = 1.0;",
      },
    },
    {
      id: "cross-domain-connect",
      title: "Incompatible cross-domain connect()",
      description: "Connects causal RealOutput signal directly to rotational Flange_a (M3003)",
      category: "topology",
      code: "M3003",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "after-open",
        fallbackRegex: /\bequation\b(?![\s\S]*\bequation\b)/,
        snippet: "\n  connect(shoulderCmd.y, shoulderJoint.flange_a);",
      },
    },
    {
      id: "contradictory-param-bounds",
      title: "Contradictory parameter min/max bounds",
      description: "Declares Real parameter with min (50.0) exceeding max (10.0) (M4076)",
      category: "physics",
      code: "M4076",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /\bequation\b(?![\s\S]*\bequation\b)/,
        snippet: '  parameter Real K_unsat(min = 50.0, max = 10.0) = 25.0 "Contradictory min/max bounds";\n',
      },
    },
    {
      id: "type-mismatch-binding",
      title: "Type mismatch in parameter binding",
      description: "Assigns a String literal to a Real parameter (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        cstNodeTypes: ["equation_section", "equation_clause"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /\bequation\b(?![\s\S]*\bequation\b)/,
        snippet: '  parameter Real R_fault = "1000_ohm" "Faulty string binding";\n',
      },
    },
  ],

  ampl: [
    {
      id: "bounds-conflict",
      title: "Conflicting variable lower and upper bounds",
      description: "Declares variable p_fault with lower bound (250) exceeding upper bound (80) (M9506)",
      category: "physics",
      code: "M9506",
      anchor: {
        position: "before",
        fallbackRegex: /\nminimize\b/i,
        snippet: "var p_fault >= 250, <= 80;\n",
      },
    },
    {
      id: "division-by-zero",
      title: "Division by zero in constraint",
      description: "Constraint divides dispatch power by literal zero (M9507)",
      category: "physics",
      code: "M9507",
      anchor: {
        position: "after",
        snippet: "\nsubject to Fault_ZeroDiv {t in PERIODS}:\n  p_dis[t] / 0 <= bess_pmax;",
      },
    },
    {
      id: "undeclared-set",
      title: "Undeclared index set in constraint",
      description: "Constraint indexes over undefined set MISSING_BUSES (M9502)",
      category: "semantic",
      code: "M9502",
      anchor: {
        position: "after",
        snippet: "\nsubject to Fault_Cap {k in MISSING_BUSES}:\n  sum {t in PERIODS} p_dis[t] <= 100;",
      },
    },
    {
      id: "missing-semicolon",
      title: "Missing semicolon terminator",
      description: "AMPL parameter declaration missing trailing semicolon (M9501)",
      category: "syntax",
      code: "M9501",
      anchor: {
        position: "after",
        snippet: "\nparam broken_limit >= 0",
      },
    },
  ],

  sysml2: [
    {
      id: "smt-thermal-violation",
      title: "SMT requirement falsification (WindingThermalReq)",
      description: "Injects peakWindingTempC = 148.0 C violating require constraint <= 130.0 C (S5009)",
      category: "physics",
      code: "S5009",
      anchor: {
        cstNodeTypes: ["NamespaceBody", "PackageBody", "Package", "package_body", "namespace_body", "package"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet:
          "  part def OverheatedActuator :> SmartActuatorSystem { attribute :>> peakWindingTempC = 148.0; }\n  part overheatedActuator : OverheatedActuator;\n  satisfy WindingThermalReq by overheatedActuator;\n",
      },
    },
    {
      id: "broken-connection",
      title: "Incompatible port connection types",
      description: "Connects incompatible CanFdPort and ThermalPort interfaces (S3002)",
      category: "topology",
      code: "S3002",
      anchor: {
        cstNodeTypes: ["NamespaceBody", "PackageBody", "Package", "package_body", "namespace_body", "package"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet:
          "  part def FaultyActuatorHarness { part p1 : VlaPolicyHost; part p2 : PmsmJointDrive; connection badBus connect p1.canOut to p2.thermalOut; }\n",
      },
    },
    {
      id: "state-machine-deadlock",
      title: "State machine deadlock (incomplete transition guards)",
      description: "Adds guarded transitions with uncovered gap in DeadlockedMode (S5008)",
      category: "physics",
      code: "S5008",
      anchor: {
        cstNodeTypes: ["NamespaceBody", "PackageBody", "Package", "package_body", "namespace_body", "package"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet:
          "  state def DeadlockedMode {\n    state active;\n    state safe;\n    attribute busV : Real;\n    transition t1 first active if busV > 900.0 then safe;\n    transition t2 first active if busV < 100.0 then safe;\n  }\n",
      },
    },
    {
      id: "undefined-part-type",
      title: "Unresolved part type reference",
      description: "Declares a part typed by an undefined definition (S2002)",
      category: "semantic",
      code: "S2002",
      anchor: {
        cstNodeTypes: ["NamespaceBody", "PackageBody", "Package", "package_body", "namespace_body", "package"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: "  part faultSensor : NonExistentSensorType;\n",
      },
    },
  ],

  reqif: [
    {
      id: "duplicate-spec-object-id",
      title: "Duplicate SPEC-OBJECT identifier",
      description: "Redeclares existing requirement identifier REQ-SYS-001 (7006)",
      category: "semantic",
      code: "7006",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SPEC-OBJECTS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SPEC-OBJECTS>/,
        snippet:
          '  <SPEC-OBJECT IDENTIFIER="REQ-SYS-001" LONG-NAME="Duplicate Braking Spec">\n          <VALUES><ATTRIBUTE-VALUE-STRING THE-VALUE="Duplicate requirement ID collision." /></VALUES>\n        </SPEC-OBJECT>\n      ',
      },
    },
    {
      id: "dangling-relation",
      title: "Dangling SPEC-RELATION target",
      description: "Traceability relation targets nonexistent REQ-MISSING-999 (7001)",
      category: "topology",
      code: "7001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SPEC-RELATIONS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SPEC-RELATIONS>/,
        snippet:
          '  <SPEC-RELATION IDENTIFIER="REL-FAULT">\n          <SOURCE><SPEC-OBJECT-REF>REQ-SW-002</SPEC-OBJECT-REF></SOURCE>\n          <TARGET><SPEC-OBJECT-REF>REQ-MISSING-999</SPEC-OBJECT-REF></TARGET>\n        </SPEC-RELATION>\n      ',
      },
    },
    {
      id: "empty-requirement-text",
      title: "Safety requirement with empty attribute value",
      description: "Safety-critical ASIL-D SPEC-OBJECT omits requirement description text (7012)",
      category: "semantic",
      code: "7012",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SPEC-OBJECTS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SPEC-OBJECTS>/,
        snippet:
          '  <SPEC-OBJECT IDENTIFIER="REQ-EMPTY-004" ASIL="ASIL-D" LONG-NAME="Unspecified Safety Requirement">\n          <VALUES><ATTRIBUTE-VALUE-STRING THE-VALUE="" /></VALUES>\n        </SPEC-OBJECT>\n      ',
      },
    },
    {
      id: "unclosed-spec-tag",
      title: "Malformed unclosed SPEC-OBJECT tag",
      description: "Introduces an unclosed XML element in SPEC-OBJECTS (REQIF-PARSE-ERROR)",
      category: "syntax",
      code: "REQIF-PARSE-ERROR",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SPEC-OBJECTS>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SPEC-OBJECTS>/,
        snippet: '  <SPEC-OBJECT IDENTIFIER="REQ-BROKEN" LONG-NAME="Unclosed Tag"\n      ',
      },
    },
  ],

  magicdraw: [
    {
      id: "dangling-connector",
      title: "Dangling UML assembly connector end",
      description: "Connector references nonexistent role p_nonexistent (M9928)",
      category: "topology",
      code: "M9928",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/uml:Model>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/uml:Model>/,
        snippet:
          '    <packagedElement xmi:type="uml:Class" xmi:id="blk_conn_fault" name="FaultyHarness">\n      <ownedConnector xmi:type="uml:Connector" xmi:id="conn_fault" name="brokenLink">\n        <end xmi:id="e_1" role="p_cmd"/>\n        <end xmi:id="e_2" role="p_nonexistent"/>\n      </ownedConnector>\n    </packagedElement>\n',
      },
    },
    {
      id: "duplicate-xmi-id",
      title: "Duplicate XMI element identifier",
      description: "Reuses existing xmi:id blk_fcc in FlightControlSystem (M9924)",
      category: "semantic",
      code: "M9924",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/uml:Model>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/uml:Model>/,
        snippet: '    <packagedElement xmi:type="uml:Class" xmi:id="blk_fcc" name="DuplicateFCC"/>\n',
      },
    },
    {
      id: "unresolved-property-type",
      title: "Unresolved ownedAttribute type",
      description: "Property badSignal references undefined type UnknownSignalType (M9927)",
      category: "type",
      code: "M9927",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/uml:Model>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/uml:Model>/,
        snippet:
          '    <packagedElement xmi:type="uml:Class" xmi:id="blk_fault" name="FaultMonitor">\n      <ownedAttribute xmi:id="p_bad" name="badSignal" type="UnknownSignalType"/>\n    </packagedElement>\n',
      },
    },
    {
      id: "orphan-stereotype",
      title: "Orphan SysML stereotype application",
      description: "Stereotype «Block» references nonexistent base_Class blk_missing_99 (M9925)",
      category: "semantic",
      code: "M9925",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/xmi:XMI>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/xmi:XMI>/,
        snippet: '  <sysml:Block xmi:id="st_orphan_fault" base_Class="blk_missing_99"/>\n',
      },
    },
  ],

  oscal: [
    {
      id: "invalid-uuid-format",
      title: "Invalid RFC 4122 component UUID",
      description: "System component declares a malformed non-UUID identifier (M8201)",
      category: "semantic",
      code: "M8201",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\]\s*\n\s*\},\s*\n\s*"control-implementation"/,
        snippet:
          ',\n        {\n          "uuid": "not-a-valid-uuid-v4",\n          "type": "software",\n          "title": "Faulty Telemetry Module",\n          "status": { "state": "operational" }\n        }',
      },
    },
    {
      id: "dangling-component-uuid",
      title: "Dangling by-components reference",
      description: "Control implementation references nonexistent component-uuid (M8202)",
      category: "topology",
      code: "M8202",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\]\s*\n\s*\}\s*\n\s*\}\s*\n\}/,
        snippet:
          ',\n        {\n          "uuid": "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",\n          "control-id": "sc-7",\n          "by-components": [\n            {\n              "component-uuid": "99999999-9999-4999-8999-999999999999",\n              "description": "References nonexistent system component UUID."\n            }\n          ]\n        }',
      },
    },
    {
      id: "unresolved-control-id",
      title: "Unresolved NIST SP 800-53 control-id",
      description: "Implemented requirement references nonexistent control zz-99 (M8202)",
      category: "semantic",
      code: "M8202",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\]\s*\n\s*\}\s*\n\s*\}\s*\n\}/,
        snippet:
          ',\n        {\n          "uuid": "cccccccc-dddd-4eee-8fff-000000000000",\n          "control-id": "zz-99",\n          "by-components": [\n            {\n              "component-uuid": "11111111-2222-4333-8444-555555555555",\n              "description": "References nonexistent control identifier zz-99."\n            }\n          ]\n        }',
      },
    },
    {
      id: "malformed-json-property",
      title: "Unclosed OSCAL JSON object",
      description: "Injects an unclosed JSON property inside system-security-plan (M8200)",
      category: "syntax",
      code: "M8200",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\}\s*\n\s*\}\s*$/,
        snippet: ',\n    "malformed-metadata": { "unclosed": true',
      },
    },
  ],

  ssp: [
    {
      id: "undefined-connector-ref",
      title: "Dangling SSP connector reference",
      description: "Connection references nonexistent connector missing_port (7008)",
      category: "topology",
      code: "7008",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ssd:Connections>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ssd:Connections>/,
        snippet:
          '      <ssd:Connection startElement="SkyhookController" startConnector="missing_port" endElement="HydraulicActuator" endConnector="u_valve" />\n',
      },
    },
    {
      id: "duplicate-component",
      title: "Duplicate SSP component name",
      description: "Redeclares SkyhookController inside ActiveSuspensionRoot (7005)",
      category: "semantic",
      code: "7005",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ssd:Elements>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ssd:Elements>/,
        snippet:
          '      <ssd:Component name="SkyhookController" source="resources/Duplicate.fmu">\n        <ssd:Connectors><ssd:Connector name="u_valve" kind="output" /></ssd:Connectors>\n      </ssd:Component>\n',
      },
    },
    {
      id: "invalid-connector-kind",
      title: "Invalid SSP connector kind",
      description: "Connector declares unsupported kind 'bidirectional' (7003)",
      category: "type",
      code: "7003",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ssd:Elements>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ssd:Elements>/,
        snippet:
          '      <ssd:Component name="FaultMonitor" source="resources/FaultMonitor.fmu">\n        <ssd:Connectors><ssd:Connector name="diag_sig" kind="bidirectional" /></ssd:Connectors>\n      </ssd:Component>\n',
      },
    },
    {
      id: "invalid-experiment-bounds",
      title: "Inverted DefaultExperiment time bounds",
      description: "DefaultExperiment stopTime (10.0) is less than startTime (20.0) (SSP_INVALID_EXPERIMENT_BOUNDS)",
      category: "physics",
      code: "SSP_INVALID_EXPERIMENT_BOUNDS",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/ssd:SystemStructureDescription>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ssd:SystemStructureDescription>/,
        snippet: '  <ssd:DefaultExperiment startTime="20.0" stopTime="10.0" />\n',
      },
    },
  ],

  owl2: [
    {
      id: "disjoint-contradiction",
      title: "Tableau unsatisfiable class (≡ owl:Nothing)",
      description: "Declares FlightControlComputer disjoint from its superclass AvionicsLRU (O5003)",
      category: "physics",
      code: "O5003",
      anchor: {
        cstNodeTypes: ["Ontology", "OntologyDocument", "ontology", "ontology_document"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\)\s*$/,
        snippet: "  DisjointClasses(:FlightControlComputer :AvionicsLRU)\n",
      },
    },
    {
      id: "abox-functional-clash",
      title: "Tableau ABox functional property clash",
      description: "Assigns FunctionalObjectProperty :poweredByBus to two DifferentIndividuals (O5004)",
      category: "physics",
      code: "O5004",
      anchor: {
        cstNodeTypes: ["Ontology", "OntologyDocument", "ontology", "ontology_document"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\)\s*$/,
        snippet: "  ObjectPropertyAssertion(:poweredByBus :FCC_Primary :Bus_28V_B)\n",
      },
    },
    {
      id: "non-simple-role-cardinality",
      title: "OWL 2 DL non-simple role in cardinality",
      description: "Uses TransitiveObjectProperty :propagatesFaultTo inside ObjectMinCardinality (O4001)",
      category: "semantic",
      code: "O4001",
      anchor: {
        cstNodeTypes: ["Ontology", "OntologyDocument", "ontology", "ontology_document"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\)\s*$/,
        snippet: "  SubClassOf(:AvionicsLRU ObjectMinCardinality(2 :propagatesFaultTo :AvionicsLRU))\n",
      },
    },
    {
      id: "illegal-property-punning",
      title: "Illegal OWL 2 DL property punning",
      description: "Declares :commandsActuator as both ObjectProperty and DataProperty (O3001)",
      category: "type",
      code: "O3001",
      anchor: {
        cstNodeTypes: ["Ontology", "OntologyDocument", "ontology", "ontology_document"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /\)\s*$/,
        snippet: "  Declaration(DataProperty(:commandsActuator))\n",
      },
    },
  ],

  sparql: [
    {
      id: "duplicate-prefix",
      title: "Duplicate PREFIX declaration",
      description: "Redeclares prefix ms: with a conflicting namespace IRI (2002)",
      category: "semantic",
      code: "2002",
      anchor: {
        position: "before",
        fallbackRegex: /\nSELECT\b/i,
        snippet: "\nPREFIX ms:   <https://modelscript.org/ns/duplicate#>",
      },
    },
    {
      id: "undeclared-prefix-triple",
      title: "Undeclared namespace prefix in BGP",
      description: "Uses undefined prefix undeclaredNs: in WHERE graph pattern (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*FILTER\b/i,
        snippet: "\n  ?run undeclaredNs:faultFlag ?faultStatus .",
      },
    },
    {
      id: "unbound-projection-var",
      title: "Unbound variable in SELECT projection",
      description: "Projects variable ?unboundMargin not bound in WHERE clause (M2003)",
      category: "type",
      code: "M2003",
      anchor: {
        position: "before",
        fallbackRegex: /\bWHERE\s*\{/i,
        snippet: "?unboundMargin ",
      },
    },
    {
      id: "unclosed-group-pattern",
      title: "Unclosed OPTIONAL graph pattern",
      description: "Missing closing brace in SPARQL group graph pattern (1001)",
      category: "syntax",
      code: "1001",
      anchor: {
        position: "after",
        snippet: "\nOPTIONAL { ?run ms:missingClosingBrace ?val",
      },
    },
  ],

  csv: [
    {
      id: "non-monotonic-time",
      title: "Non-monotonic timestamp sequence",
      description: "Appends row with timestamp 55.0 preceding previous 60.0 (CSV1007)",
      category: "physics",
      code: "CSV1007",
      anchor: {
        position: "after",
        snippet: "\n55.0,789.5,45.0,88.4,31.0",
      },
    },
    {
      id: "invalid-numeric-cell",
      title: "Non-numeric value in voltage column",
      description: "Places non-numeric string NaN_VOLT in numeric voltage_v column (CSV1006)",
      category: "type",
      code: "CSV1006",
      anchor: {
        position: "after",
        snippet: "\n70.0,NaN_VOLT,50.0,88.0,31.5",
      },
    },
    {
      id: "column-count-mismatch",
      title: "Row column count mismatch",
      description: "Appends truncated 3-column record against 5-column header (CSV1005)",
      category: "semantic",
      code: "CSV1005",
      anchor: {
        position: "after",
        snippet: "\n80.0,786.0,40.0",
      },
    },
    {
      id: "unclosed-quote",
      title: "Unterminated quoted CSV field",
      description: "Row contains an unclosed double-quote literal (CSV1001)",
      category: "syntax",
      code: "CSV1001",
      anchor: {
        position: "after",
        snippet: '\n90.0,"785.0,35.0,87.5,31.8',
      },
    },
  ],

  // ── Electrical Power Grids & Protection (23) ────────────────────────────────

  pscad: [
    {
      id: "bergeron-travel-underflow",
      title: "Bergeron line travel-time underflow",
      description: "Shortens 0.5 km line so wave propagation delay tau < dt (M6006)",
      category: "physics",
      code: "M6006",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/schematic>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/schematic>/,
        snippet:
          '        <User classid="UserCmp" defn="master:tline_3p" id="TL_SHORT" x="630" y="90" orient="0">\n          <param name="Name" value="TooShort_0p5km"/>\n          <param name="Length" value="0.5"/>\n          <param name="R" value="0.032"/>\n          <param name="L" value="0.00105"/>\n          <param name="C" value="1.15e-8"/>\n          <port name="in" pos="[-40, 0]"/>\n          <port name="out" pos="[40, 0]"/>\n        </User>\n',
      },
    },
    {
      id: "dangling-wire",
      title: "Floating isolated 230 kV bus",
      description: "Adds an unconnected energized bus Bus_Floating_999 (M6001)",
      category: "topology",
      code: "M6001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/schematic>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/schematic>/,
        snippet:
          '        <Bus name="Floating_230kV" id="Bus_Floating_999" x="580" y="340" length="50" vbase="230.0"/>\n',
      },
    },
    {
      id: "duplicate-component-id",
      title: "Duplicate UserCmp identifier (T_PV1)",
      description: "Reuses existing transformer identifier T_PV1 in schematic (M6009)",
      category: "semantic",
      code: "M6009",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/schematic>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/schematic>/,
        snippet:
          '        <User classid="UserCmp" defn="master:xfmr-3p2w" id="T_PV1" x="370" y="90" orient="0">\n          <param name="Name" value="DupStepUp"/>\n          <param name="V1" value="34.5"/>\n          <param name="V2" value="230.0"/>\n        </User>\n',
      },
    },
    {
      id: "negative-base-kv",
      title: "Invalid negative resistor parameter",
      description: "Injects passive resistor with negative resistance R = -5.0 ohm (M6003)",
      category: "physics",
      code: "M6003",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/schematic>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/schematic>/,
        snippet:
          '        <User classid="UserCmp" defn="master:resistor" id="R_NEG_FAULT" x="580" y="90" orient="0">\n          <param name="Name" value="NegResistorFault"/>\n          <param name="R" value="-5.0"/>\n        </User>\n',
      },
    },
    {
      id: "fortran-udm-hardcoded-delt",
      title: "Fortran UDM hardcoded EMT timestep",
      description: "Injects inline Fortran UDM using 50e-6 instead of DELT (CIGRE TB 825 / M6070)",
      category: "semantic",
      code: "M6070",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/definitions>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/definitions>/,
        snippet:
          '    <definition name="Palmyra_Faulty_VSG" type="module">\n      <script>\n        <segment name="Fortran"><![CDATA[\n          REAL DT_FIXED\n          DT_FIXED = 50.0e-6\n        ]]></segment>\n      </script>\n    </definition>\n',
      },
    },
  ],

  psse: [
    {
      id: "inverted-reactive-limits",
      title: "Inverted generator reactive limits (Qmin > Qmax)",
      description: "Generator on Bus 103 declares Qmax=-80 < Qmin=+120 Mvar (P3001)",
      category: "physics",
      code: "P3001",
      anchor: {
        cstNodeTypes: ["generator_section", "generator_data"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /^0\s*\/\s*END OF GENERATOR DATA/im,
        snippet:
          "103, '9 ', 40.0, 0.0, -80.0, 120.0, 1.025, 0, 100.0, 0.0, 0.15, 0.0, 0.0, 1.0, 1, 100.0, 80.0, 10.0, 1, 1.0\n",
      },
    },
    {
      id: "zero-branch-reactance",
      title: "Non-positive branch reactance (X <= 0)",
      description: "Transmission branch 101-102 has X = 0.0 causing Y-bus singularity (P4001)",
      category: "physics",
      code: "P4001",
      anchor: {
        cstNodeTypes: ["branch_section", "branch_data"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /^0\s*\/\s*END OF BRANCH DATA/im,
        snippet: "101, 102, '9 ', 0.005, 0.000, 0.010, 200.0, 200.0, 240.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0.0, 1, 1.0\n",
      },
    },
    {
      id: "overvoltage-bus",
      title: "NERC substation overvoltage (1.15 pu) & island",
      description: "Adds isolated energized bus 99999 exceeding 1.10 pu statutory bound (P2005)",
      category: "physics",
      code: "P2005",
      anchor: {
        cstNodeTypes: ["bus_section", "bus_data"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /^0\s*\/\s*END OF BUS DATA/im,
        snippet: "99999, 'FAULT_BUS   ', 230.000, 1, 1, 1, 1, 1.15000, 0.0000, 1.10, 0.90, 1.10, 0.90\n",
      },
    },
    {
      id: "dangling-load-bus",
      title: "Load on nonexistent bus 88888",
      description: "Load record references an undefined bus number (P1001)",
      category: "topology",
      code: "P1001",
      anchor: {
        cstNodeTypes: ["load_section", "load_data"],
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /^0\s*\/\s*END OF LOAD DATA/im,
        snippet: "88888, '1 ', 1, 1, 1, 95.0, 30.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0\n",
      },
    },
  ],

  powerfactory: [
    {
      id: "floating-terminal",
      title: "Floating isolated PowerFactory terminal",
      description: "Declares an unconnected ElmTerm substation bus (PF1001)",
      category: "topology",
      code: "PF1001",
      anchor: {
        position: "before",
        fallbackRegex: /^/,
        snippet: '<ElmTerm loc_name="Term_Floating_Fault" uknom="110.0" />\n',
      },
    },
    {
      id: "zero-length-line",
      title: "Non-positive line length and missing R1",
      description: "ElmLne specifies dline=0 km and lacks R1/type definition (PF1002)",
      category: "physics",
      code: "PF1002",
      anchor: {
        position: "before",
        fallbackRegex: /^/,
        snippet: '<ElmLne loc_name="Line_ZeroLen_Fault" bus1="Term_A" bus2="Term_B" dline="0" />\n',
      },
    },
    {
      id: "voltage-setpoint-out-of-range",
      title: "Generator voltage setpoint out of bounds",
      description: "ElmSym voltage setpoint 1.35 pu exceeds [0.8, 1.2] pu range (PF1004)",
      category: "physics",
      code: "PF1004",
      anchor: {
        position: "before",
        fallbackRegex: /^/,
        snippet: '<ElmSym loc_name="Gen_Vset_Fault" bus1="Term_G" usetp="1.35" pgini="80" sgini="100" />\n',
      },
    },
    {
      id: "power-exceeds-mbase",
      title: "Generator active power exceeds MVA rating",
      description: "ElmSym scheduled power 160 MW exceeds rated 100 MVA (PF1005)",
      category: "physics",
      code: "PF1005",
      anchor: {
        position: "before",
        fallbackRegex: /^/,
        snippet: '<ElmSym loc_name="Gen_Overload_Fault" bus1="Term_G" usetp="1.0" pgini="160" sgini="100" />\n',
      },
    },
  ],

  pslf: [
    {
      id: "dangling-branch-bus",
      title: "PSLF branch to nonexistent bus 999",
      description: "Branch card connects to undefined bus 999 (PSLF-E002)",
      category: "topology",
      code: "PSLF-E002",
      anchor: {
        position: "after",
        snippet: '\nl 1 999 "9" 1 0.0015 0.0450 0.0800 600.0',
      },
    },
    {
      id: "dangling-transformer-bus",
      title: "PSLF transformer to nonexistent bus 888",
      description: "Transformer card references undefined bus 888 (PSLF-E003)",
      category: "topology",
      code: "PSLF-E003",
      anchor: {
        position: "after",
        snippet: '\nt 1 888 "T9" 1 0.005 0.080 1.0 0.0 500.0',
      },
    },
    {
      id: "inverted-gen-q-limits",
      title: "Inverted generator Qmax/Qmin limits",
      description: "Generator Qmax (-100 MVAR) is less than Qmin (300 MVAR) (PSLF-E005)",
      category: "physics",
      code: "PSLF-E005",
      anchor: {
        position: "after",
        snippet: '\ng 1 "9" 1 200.0 50.0 -100.0 300.0 1.03 550.0 0.0 0.20',
      },
    },
    {
      id: "negative-branch-reactance",
      title: "Negative branch series reactance",
      description: "Branch card specifies non-positive reactance X=-0.045 pu (PSLF-W001)",
      category: "physics",
      code: "PSLF-W001",
      anchor: {
        position: "after",
        snippet: '\nl 1 2 "8" 1 0.0015 -0.0450 0.0800 600.0',
      },
    },
  ],

  cgmes: [
    {
      id: "orphan-terminal",
      title: "Orphan CIM Terminal reference",
      description: "Terminal references nonexistent ConductingEquipment #Eq_Missing_99 (C1002)",
      category: "topology",
      code: "C1002",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/rdf:RDF>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet:
          '  <cim:Terminal rdf:ID="Term_Orphan_Fault">\n    <cim:IdentifiedObject.name>Orphan_Term</cim:IdentifiedObject.name>\n    <cim:Terminal.ConductingEquipment rdf:resource="#Eq_Missing_99"/>\n  </cim:Terminal>\n',
      },
    },
    {
      id: "dangling-substation-ref",
      title: "Dangling Substation rdf:resource",
      description: "VoltageLevel references nonexistent #Sub_Missing_999 (C1011)",
      category: "topology",
      code: "C1011",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/rdf:RDF>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet:
          '  <cim:VoltageLevel rdf:ID="VL_FAULT">\n    <cim:IdentifiedObject.name>Orphan_220kV</cim:IdentifiedObject.name>\n    <cim:VoltageLevel.Substation rdf:resource="#Sub_Missing_999"/>\n  </cim:VoltageLevel>\n',
      },
    },
    {
      id: "negative-line-resistance",
      title: "Zero/negative ACLineSegment impedance",
      description: "Transmission line specifies non-positive r=-2.40 and x=0.0 (C1007)",
      category: "physics",
      code: "C1007",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/rdf:RDF>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet:
          '  <cim:ACLineSegment rdf:ID="Line_NegR">\n    <cim:IdentifiedObject.name>Faulty_NegR_Line</cim:IdentifiedObject.name>\n    <cim:Conductor.length>50.0</cim:Conductor.length>\n    <cim:ACLineSegment.r>-2.40</cim:ACLineSegment.r>\n    <cim:ACLineSegment.x>0.0</cim:ACLineSegment.x>\n  </cim:ACLineSegment>\n',
      },
    },
    {
      id: "unclosed-cim-tag",
      title: "Malformed unclosed CIM XML element",
      description: "EnergyConsumer tag lacks closing angle bracket (C1000)",
      category: "syntax",
      code: "C1000",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/rdf:RDF>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/rdf:RDF>/,
        snippet: '  <cim:EnergyConsumer rdf:ID="Load_Broken"\n',
      },
    },
  ],

  opendss: [
    {
      id: "undefined-bus",
      title: "Undefined bus reference in Line",
      description: "Line connects to nonexistent bus NonExistentBus (M8201)",
      category: "topology",
      code: "M8201",
      anchor: {
        position: "after",
        snippet: "\nNew Line.FaultLine Phases=3 Bus1=NonExistentBus.1.2.3 Bus2=LoadBus.1.2.3",
      },
    },
    {
      id: "negative-impedance",
      title: "Negative line resistance R1",
      description: "Positive-sequence resistance R1 must be non-negative (M8204)",
      category: "physics",
      code: "M8204",
      anchor: {
        position: "after",
        snippet: "\nNew Line.NegRes Phases=3 Bus1=SourceBus Bus2=LoadBus R1=-0.45 X1=0.25",
      },
    },
    {
      id: "malformed-command",
      title: "Malformed OpenDSS property",
      description: "Incomplete property assignment in New command (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nNew Load.BrokenLoad kW=",
      },
    },
  ],

  ocpp: [
    {
      id: "power-limit-exceeded",
      title: "EVSE aggregate power exceeds gridLimitKW",
      description: "Adds 350 kW EVSE exceeding station 180.0 kW transformer limit (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: '  evse 3 {\n    connector 1 {\n      type: "CCS2"\n      maxPowerKW: 350.0\n    }\n  }\n',
      },
    },
    {
      id: "invalid-soc-range",
      title: "Inverted EV session SoC targets",
      description: "Session targetSoC (0.40) is below currentSoC (0.92) (3002)",
      category: "physics",
      code: "3002",
      anchor: {
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet:
          '  evse 4 {\n    connector 1 {\n      type: "CCS2"\n      maxPowerKW: 50.0\n      currentSession: {\n        transactionId: "TX-FAULT-SOC"\n        evBatteryCapacityKWh: 75.0\n        currentSoC: 0.92\n        targetSoC: 0.40\n        departureMinutes: 30\n      }\n    }\n  }\n',
      },
    },
    {
      id: "invalid-connector-id",
      title: "Invalid connector ID 0 on duplicate EVSE",
      description: "Connector ID must be positive integer and EVSE 1 is duplicated (4001)",
      category: "semantic",
      code: "4001",
      anchor: {
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: '  evse 1 {\n    connector 0 {\n      type: "Type2"\n      maxPowerKW: 22.0\n    }\n  }\n',
      },
    },
    {
      id: "unclosed-evse-block",
      title: "Unclosed EVSE configuration block",
      description: "Missing closing braces in evse 5 connector block (1001)",
      category: "syntax",
      code: "1001",
      anchor: {
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: '  evse 5 {\n    connector 1 {\n      type: "CCS2"\n',
      },
    },
  ],

  openadr: [
    {
      id: "negative-duration",
      title: "Negative demand-response interval duration",
      description: "Interval durationSeconds (-1800) must be strictly positive (3001)",
      category: "physics",
      code: "3001",
      anchor: {
        position: "before",
        fallbackRegex: /\}\s*\n\s*\}\s*$/,
        snippet:
          '\n    interval {\n      start: "2026-07-15T17:00:00Z"\n      durationSeconds: -1800\n      payload: 75.0\n    }',
      },
    },
    {
      id: "invalid-signal-payload",
      title: "Negative setpoint signal payload",
      description: "Demand-response setpoint payload (-500.0) violates signal bounds (3002)",
      category: "type",
      code: "3002",
      anchor: {
        position: "before",
        fallbackRegex: /\}\s*\n\s*\}\s*$/,
        snippet:
          '\n    interval {\n      start: "2026-07-15T18:00:00Z"\n      durationSeconds: 3600\n      payload: -500.0\n    }',
      },
    },
    {
      id: "empty-event-intervals",
      title: "OpenADR event with zero intervals",
      description: "Active DR event defines no dispatch intervals (4001)",
      category: "semantic",
      code: "4001",
      anchor: {
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet:
          '  event "DR_EMPTY_02" {\n    status: "active"\n    signalType: "level"\n    targetVenId: "VEN-UNKNOWN"\n  }\n',
      },
    },
    {
      id: "malformed-event-block",
      title: "Unclosed OpenADR event block",
      description: "Event declaration is missing closing brace (1001)",
      category: "syntax",
      code: "1001",
      anchor: {
        position: "before-close",
        fallbackRegex: /\}\s*$/,
        snippet: '  event "DR_BROKEN" {\n    status: "active"\n',
      },
    },
  ],

  matpower: [
    {
      id: "duplicate-bus-id",
      title: "Duplicate bus index in mpc.bus",
      description: "Redeclares bus number 1 in MATPOWER bus matrix (DUPLICATE_BUS)",
      category: "semantic",
      code: "DUPLICATE_BUS",
      anchor: {
        position: "before",
        fallbackRegex: /\n\];\s*\nmpc\.gen\b/,
        snippet: "\n  1 1 50  10 0 0 1 1.00 -1.0 345 1 1.1 0.9;",
      },
    },
    {
      id: "inverted-voltage-limits",
      title: "Inverted bus Vmax/Vmin limits",
      description: "Bus 4 specifies Vmax (0.85 pu) below Vmin (1.15 pu) (VOLTAGE_LIMITS_INVERTED)",
      category: "physics",
      code: "VOLTAGE_LIMITS_INVERTED",
      anchor: {
        position: "before",
        fallbackRegex: /\n\];\s*\nmpc\.gen\b/,
        snippet: "\n  4 1 80  20 0 0 1 0.98 -4.0 345 1 0.85 1.15;",
      },
    },
    {
      id: "dangling-branch-bus",
      title: "Branch referencing undefined bus 999",
      description: "Transmission branch connects to nonexistent bus 999 (DANGLING_BRANCH)",
      category: "topology",
      code: "DANGLING_BRANCH",
      anchor: {
        position: "before",
        fallbackRegex: /\n\];\s*$/,
        snippet: "\n  3 999 0.015 0.090 0.100 250 250 250 0 0 1 -360 360;",
      },
    },
    {
      id: "dangling-gen-bus",
      title: "Generator referencing undefined bus 888",
      description: "Generator connects to nonexistent bus 888 (MP2003)",
      category: "topology",
      code: "MP2003",
      anchor: {
        position: "before",
        fallbackRegex: /\n\];\s*\nmpc\.branch\b/,
        snippet: "\n  888 50.0 0.0 100 -100 1.00 100 1 200 10;",
      },
    },
  ],

  comtrade: [
    {
      id: "channel-count-mismatch",
      title: "Analog channel count mismatch",
      description: "Adds a 4th analog channel when header declares 3A (INDEX_MISMATCH)",
      category: "semantic",
      code: "INDEX_MISMATCH",
      anchor: {
        position: "before",
        fallbackRegex: /\n1,52A_TRIP,/,
        snippet: "\n4,IC,,,A,0.5,0,0,-32767,32767,2000,5,P",
      },
    },
    {
      id: "negative-line-frequency",
      title: "Negative nominal line frequency",
      description: "Line frequency must be strictly positive Hz (INVALID_LINE_FREQUENCY)",
      category: "physics",
      code: "INVALID_LINE_FREQUENCY",
      anchor: {
        position: "replace-match",
        replacePattern: /^60\.0$/m,
        fallbackRegex: /^60\.0$/m,
        snippet: "-60.0",
      },
    },
    {
      id: "zero-sample-rate",
      title: "Zero COMTRADE sampling rate",
      description: "Sampling rate 0 Hz invalidates oscillography timebase (CT4001)",
      category: "physics",
      code: "CT4001",
      anchor: {
        position: "replace-match",
        replacePattern: /^4800,8$/m,
        fallbackRegex: /^4800,8$/m,
        snippet: "0,8",
      },
    },
    {
      id: "zero-analog-multiplier",
      title: "Zero analog scaling multiplier",
      description: "Analog channel VA multiplier A=0.0 flattens measurements (CT3001)",
      category: "physics",
      code: "CT3001",
      anchor: {
        position: "replace-match",
        replacePattern: /^1,VA,A,,kV,0\.1,/m,
        fallbackRegex: /^1,VA,A,,kV,0\.1,/m,
        snippet: "1,VA,A,,kV,0.0,",
      },
    },
  ],

  scl: [
    {
      id: "duplicate-ied-name",
      title: "Duplicate IED name in SCL",
      description: "Redeclares IED_PROT_01 inside substation configuration (SCL1002)",
      category: "semantic",
      code: "SCL1002",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SCL>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SCL>/,
        snippet: '  <IED name="IED_PROT_01" type="ABB_REL670"><AccessPoint name="AP1"/></IED>\n',
      },
    },
    {
      id: "dangling-gse-reference",
      title: "Unbound GOOSE DataSet reference",
      description: "GSEControl references nonexistent DataSet DS_MISSING (SCL2002)",
      category: "topology",
      code: "SCL2002",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SCL>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SCL>/,
        snippet:
          '  <IED name="IED_FAULT_GSE" type="SEL_421"><AccessPoint name="AP1"><Server><LDevice inst="LD0"><LN0 lnClass="LLN0" inst="" lnType="LLN0_Type"><GSEControl name="gseFault" datSet="DS_MISSING" appID="0001"/></LN0></LDevice></Server></AccessPoint></IED>\n',
      },
    },
    {
      id: "empty-header-id",
      title: "Empty SCL Header id attribute",
      description: "IEC 61850 Header requires a non-empty id string (SCL1001)",
      category: "semantic",
      code: "SCL1001",
      anchor: {
        position: "replace-match",
        replacePattern: /<Header\s+id="[^"]*"/,
        fallbackRegex: /<Header\s+id="[^"]*"/,
        snippet: '<Header id=""',
      },
    },
    {
      id: "unclosed-scl-tag",
      title: "Malformed unclosed SCL XML tag",
      description: "IED declaration lacks closing angle bracket (SCL1001)",
      category: "syntax",
      code: "SCL1001",
      anchor: {
        cstNodeTypes: ["element"],
        cstNodeTextPattern: /<\/SCL>/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/SCL>/,
        snippet: '  <IED name="IED_BROKEN" type="Fault"\n',
      },
    },
  ],

  atp: [
    {
      id: "negative-branch-resistance",
      title: "Negative ATP branch resistance",
      description: "RLC branch specifies non-physical -1.50 Ohm resistance (NEGATIVE_PARAMETER)",
      category: "physics",
      code: "NEGATIVE_PARAMETER",
      anchor: {
        position: "before",
        fallbackRegex: /\n\/SWITCH\b/,
        snippet: "\n  BUS2    BUS3             -1.50    22.0   0.010",
      },
    },
    {
      id: "dangling-switch-bus",
      title: "Branch connected to dangling bus",
      description: "Branch connects to single-terminal dangling node GHOST9 (ATP2001)",
      category: "topology",
      code: "ATP2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\/SWITCH\b/,
        snippet: "\n  BUS2    GHOST9            1.20    22.0   0.010",
      },
    },
    {
      id: "inverted-time-control",
      title: "Simulation Tmax less than deltaT",
      description: "Control card sets Tmax (1.0E-5 s) smaller than step deltaT (0.050 s) (INVALID_CONTROL)",
      category: "physics",
      code: "INVALID_CONTROL",
      anchor: {
        position: "replace-match",
        replacePattern: /^\s*5\.0E-5\s+0\.050\s*$/m,
        fallbackRegex: /^\s*5\.0E-5\s+0\.050\s*$/m,
        snippet: "  0.050   1.0E-5",
      },
    },
    {
      id: "switch-timing-violation",
      title: "Switch close time after open time",
      description: "Switch closes at 1.500 s after opening at 0.500 s (ATP4001)",
      category: "physics",
      code: "ATP4001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\/SOURCE\b/,
        snippet: "\n  BUS1    BUS2      1.500   0.500",
      },
    },
  ],

  dnp3: [
    {
      id: "out-of-range-address",
      title: "DNP3 outstation address out of range",
      description: "Address 70000 exceeds 16-bit IEEE 1815 max 65519 (DNP2001)",
      category: "semantic",
      code: "DNP2001",
      anchor: {
        fallbackRegex: /<outstationAddress>\d+<\/outstationAddress>/,
        position: "replace-match",
        snippet: "<outstationAddress>70000</outstationAddress>",
      },
    },
    {
      id: "duplicate-point-index",
      title: "Duplicate Analog Input point index",
      description: "Declares colliding AnalogInput points with index 0 (DNP1001)",
      category: "semantic",
      code: "DNP1001",
      anchor: {
        fallbackRegex: /<\/dnp3DeviceProfile>/,
        position: "before",
        snippet: '  <analogInput index="0" name="DUP_AI_0"/>\n',
      },
    },
    {
      id: "negative-ai-deadband",
      title: "Negative analog input deadband",
      description: "AnalogInput deadband (-0.25) cannot be negative (DNP3001)",
      category: "physics",
      code: "DNP3001",
      anchor: {
        fallbackRegex: /<\/dnp3DeviceProfile>/,
        position: "before",
        snippet: '  <analogInput index="2" name="FAULT_FREQ_HZ" deadband="-0.25"/>\n',
      },
    },
    {
      id: "inverted-ai-limits",
      title: "Inverted AnalogInput min/max limits",
      description: "AnalogInput min (100) exceeds max (10) (DNP4001)",
      category: "physics",
      code: "DNP4001",
      anchor: {
        fallbackRegex: /<\/dnp3DeviceProfile>/,
        position: "before",
        snippet: '  <analogInput index="3" name="INV_LIMIT_AI" min="100" max="10"/>\n',
      },
    },
  ],

  oneliner: [
    {
      id: "duplicate-bus-id",
      title: "Duplicate bus identifier 101",
      description: "Redeclares existing bus 101 inside [BUS DATA] (OLX1001)",
      category: "semantic",
      code: "OLX1001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[LINE DATA\]/,
        snippet: '\n101, "DUP_SUB_138KV", 230.0, 1, 1',
      },
    },
    {
      id: "dangling-relay-branch",
      title: "Branch referencing undefined bus 999",
      description: "Line record connects to undefined bus2 999 (OLX2001)",
      category: "topology",
      code: "OLX2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[MUTUAL DATA\]/,
        snippet: '\n"L_FAULT", 101, 999, "1", 0.015, 0.085, 0.045, 0.250, 0.030, 0.018, 350.0, 24.5',
      },
    },
    {
      id: "negative-sequence-impedance",
      title: "Negative positive-sequence reactance X1",
      description: "Transmission line L_NEG specifies X1 = -0.050 pu (OLX3001)",
      category: "physics",
      code: "OLX3001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[MUTUAL DATA\]/,
        snippet: '\n"L_NEG", 101, 102, "3", 0.015, -0.050, 0.045, 0.250, 0.030, 0.018, 350.0, 24.5',
      },
    },
    {
      id: "inverted-distance-zones",
      title: "Inverted Zone 2 / Zone 1 distance reach",
      description: "Distance relay Zone 2 reach (3.0 Ohm) is below Zone 1 (8.0 Ohm) (OLX4001)",
      category: "physics",
      code: "OLX4001",
      anchor: {
        position: "after",
        snippet: '\n"DIST_FAULT", "SEL_421_BAD", "L_138A", 101, 8.00, 3.00, 0.35, 11.50, 1.00',
      },
    },
  ],

  sel: [
    {
      id: "zone2-less-than-zone1",
      title: "Distance Zone 2 reach below Zone 1",
      description: "Z2P (3.10 Ohm) is less than Z1P (4.25 Ohm) violating coordination (SEL3001)",
      category: "physics",
      code: "SEL3001",
      anchor: {
        position: "replace-match",
        replacePattern: /^Z2P\s*=\s*6\.80$/m,
        fallbackRegex: /^Z2P\s*=\s*6\.80$/m,
        snippet: "Z2P = 3.10",
      },
    },
    {
      id: "inverted-overcurrent-pickup",
      title: "Instantaneous 50P1P below 51P1P pickup",
      description: "50P1P (1.00 A) is not strictly greater than 51P1P (1.25 A) (SEL3001)",
      category: "physics",
      code: "SEL3001",
      anchor: {
        position: "before",
        fallbackRegex: /\n51P1C\s*=/,
        snippet: "\n50P1P = 1.00",
      },
    },
    {
      id: "undefined-trip-wordbit",
      title: "Unresolved Relay Word bit in trip equation",
      description: "Trip logic references undefined SEL Word bit MISSING_BIT_99 (SEL2001)",
      category: "semantic",
      code: "SEL2001",
      anchor: {
        position: "after",
        snippet: '\nTR2 = "Z1P OR MISSING_BIT_99"',
      },
    },
    {
      id: "circular-selogic-equation",
      title: "Circular SELogic equation dependency",
      description: "Introduces mutual dependency cycle between SV01_A and SV02_B (SEL4001)",
      category: "semantic",
      code: "SEL4001",
      anchor: {
        position: "after",
        snippet: '\nSV01_A = "SV02_B"\nSV02_B = "SV01_A"',
      },
    },
  ],

  c37118: [
    {
      id: "out-of-range-idcode",
      title: "Out-of-range PMU IDCODE",
      description: "PMU IDCODE 70000 exceeds IEEE C37.118 valid range [1, 65534] (C37_1001)",
      category: "semantic",
      code: "C37_1001",
      anchor: {
        position: "replace-match",
        replacePattern: /\bidcode=101\b/,
        fallbackRegex: /\bidcode=101\b/,
        snippet: "idcode=70000",
      },
    },
    {
      id: "invalid-reporting-rate",
      title: "Zero synchrophasor reporting rate",
      description: "PMU data rate=0 frames/s is non-positive (C37_1002)",
      category: "physics",
      code: "C37_1002",
      anchor: {
        position: "replace-match",
        replacePattern: /\brate=30\b/,
        fallbackRegex: /\brate=30\b/,
        snippet: "rate=0",
      },
    },
    {
      id: "duplicate-phasor-name",
      title: "Duplicate phasor channel V1_POS",
      description: "Redeclares phasor channel name V1_POS in PMU frame (C37_2001)",
      category: "semantic",
      code: "C37_2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*analog\b/,
        snippet: "\n  phasor V1_POS V mag=79674.3 ang=120.0",
      },
    },
    {
      id: "frame-frequency-deviation",
      title: "PMU frame frequency deviation (>5 Hz)",
      description: "Frame reports 45.000 Hz deviating >5 Hz from 60 Hz nominal (C37_3001)",
      category: "physics",
      code: "C37_3001",
      anchor: {
        position: "after",
        snippet: "\n  frame 2026-06-15T12:00:00.200Z 45.000 0.000",
      },
    },
  ],

  cyme: [
    {
      id: "duplicate-node-id",
      title: "Duplicate CYME NodeID N1",
      description: "Redeclares existing distribution node N1 in [NODES] (CYME2001)",
      category: "semantic",
      code: "CYME2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[SOURCES\]/,
        snippet: "\nN1 50 50 12.47",
      },
    },
    {
      id: "negative-nominal-kv",
      title: "Negative node nominal kV",
      description: "Node N_FAULT specifies non-positive nominal voltage -12.47 kV (CYME3001)",
      category: "physics",
      code: "CYME3001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[SOURCES\]/,
        snippet: "\nN_FAULT 300 40 -12.47",
      },
    },
    {
      id: "dangling-section-node",
      title: "Section referencing missing node",
      description: "Distribution section SEC_FAULT connects to undefined node N_MISSING (CYME2002)",
      category: "topology",
      code: "CYME2002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[SPOT_LOADS\]/,
        snippet: "\nSEC_FAULT N3 N_MISSING ABC 200 OH_ACSR",
      },
    },
    {
      id: "negative-section-length",
      title: "Negative distribution section length",
      description: "Section SEC_NEG specifies non-physical length -150 m (CYME3002)",
      category: "physics",
      code: "CYME3002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[SPOT_LOADS\]/,
        snippet: "\nSEC_NEG N1 N2 ABC -150 OH_ACSR",
      },
    },
  ],

  gridlabd: [
    {
      id: "dangling-line-node",
      title: "Overhead line to missing terminal",
      description: "Line object connects to undeclared node missing_terminal (GLM2001)",
      category: "topology",
      code: "GLM2001",
      anchor: {
        position: "after",
        snippet:
          '\n\nobject overhead_line {\n  name line_fault;\n  phases "ABCN";\n  from bus_load;\n  to missing_terminal;\n  length 500 ft;\n}',
      },
    },
    {
      id: "negative-nominal-voltage",
      title: "Negative node nominal_voltage",
      description: "Node bus_neg_kv defines non-physical -7200 V nominal voltage (GLM3001)",
      category: "physics",
      code: "GLM3001",
      anchor: {
        position: "after",
        snippet: '\n\nobject node {\n  name bus_neg_kv;\n  phases "ABCN";\n  nominal_voltage -7200;\n}',
      },
    },
    {
      id: "duplicate-object-name",
      title: "Duplicate GridLAB-D object name",
      description: "Redeclares load object named bus_load in feeder model (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: '\n\nobject load {\n  name bus_load;\n  phases "ABCN";\n  nominal_voltage 7200;\n}',
      },
    },
    {
      id: "unclosed-glm-object",
      title: "Unclosed GridLAB-D object block",
      description: "Fuse object is missing semicolon and closing brace (GLM1002)",
      category: "syntax",
      code: "GLM1002",
      anchor: {
        position: "after",
        snippet: "\n\nobject fuse {\n  name broken_fuse;\n  current_limit 200",
      },
    },
  ],

  iec104: [
    {
      id: "invalid-common-address",
      title: "Out-of-range ASDU Common Address",
      description: "Common address ca=70000 exceeds 16-bit IEC 60870-5-104 limit 65534 (IEC104_1001)",
      category: "semantic",
      code: "IEC104_1001",
      anchor: {
        position: "replace-match",
        replacePattern: /\bca=101\b/,
        fallbackRegex: /\bca=101\b/,
        snippet: "ca=70000",
      },
    },
    {
      id: "out-of-range-ioa",
      title: "24-bit IOA overflow",
      description: "Information Object Address 20000000 exceeds 16777215 ceiling (IEC104_2001)",
      category: "semantic",
      code: "IEC104_2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*command\b/,
        snippet: "\n  point 20000000 M_ME_TF_1 Invalid_IOA units=kV scale=1.0 init=0.0",
      },
    },
    {
      id: "duplicate-ioa",
      title: "Duplicate Information Object Address",
      description: "Reuses IOA 2001 in RTU_NORTH point mapping (IEC104_2002)",
      category: "semantic",
      code: "IEC104_2002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*command\b/,
        snippet: "\n  point 2001 M_ME_TF_1 Duplicate_IOA_2001 units=kV scale=1.0 init=138.0",
      },
    },
    {
      id: "zero-point-scale",
      title: "IEC 104 point with zero scale factor",
      description: "Setpoint Zero_Scale_Point specifies scale=0 (IEC104_3001)",
      category: "physics",
      code: "IEC104_3001",
      anchor: {
        position: "after",
        snippet: "\n  point 3201 C_SE_NC_1 Zero_Scale_Point scale=0",
      },
    },
  ],

  plscadd: [
    {
      id: "duplicate-structure-id",
      title: "Duplicate structure ID T101",
      description: "Redeclares transmission tower T101 along corridor (PLSCADD2001)",
      category: "semantic",
      code: "PLSCADD2001",
      anchor: {
        position: "before",
        fallbackRegex: /\nSPAN\b/,
        snippet: "\nSTRUCTURE T101 x=640 y=0 z=5.0 height_m=32.0",
      },
    },
    {
      id: "dangling-span-conductor",
      title: "Span references missing structure and conductor",
      description: "Span S_FAULT targets undefined T_MISSING and MissingConductor (PLSCADD2002)",
      category: "topology",
      code: "PLSCADD2002",
      anchor: {
        position: "before",
        fallbackRegex: /\nCRITERIA\b/,
        snippet: "\nSPAN S_FAULT from=T102 to=T_MISSING conductor=MissingConductor tension_n=25000",
      },
    },
    {
      id: "negative-tension",
      title: "Negative catenary horizontal tension",
      description: "Conductor span tension_n (-5000 N) must be strictly positive (PLSCADD3001)",
      category: "physics",
      code: "PLSCADD3001",
      anchor: {
        position: "before",
        fallbackRegex: /\nCRITERIA\b/,
        snippet: "\nSPAN S_NEG from=T101 to=T102 conductor=Drake tension_n=-5000",
      },
    },
    {
      id: "excessive-span-tension",
      title: "Span tension exceeds conductor rated strength",
      description: "Span S_OVER tension_n=250000 N exceeds Drake_795 rated 140000 N (PLSCADD4002)",
      category: "physics",
      code: "PLSCADD4002",
      anchor: {
        position: "after",
        snippet: "\nSPAN S_OVER from=T101 to=T102 conductor=Drake_795 tension_n=250000 min_clearance_m=5.0",
      },
    },
  ],

  powerworld: [
    {
      id: "negative-bus-kv",
      title: "Negative bus nominal voltage",
      description: "AUX Bus record defines negative -138.0 kV rating (M8202)",
      category: "physics",
      code: "M8202",
      anchor: {
        position: "before",
        fallbackRegex: /\}\s*\nDATA \(Gen\b/,
        snippet: '  99 "FAULT_NEG_KV" -138.0 "NO"\n',
      },
    },
    {
      id: "dangling-gen-bus",
      title: "Generator on undefined bus 888",
      description: "Gen record references nonexistent BusNum 888 (M8201)",
      category: "topology",
      code: "M8201",
      anchor: {
        position: "before",
        fallbackRegex: /\}\s*\nDATA \(Branch\b/,
        snippet: '  888 "1" 50.0 1.00\n',
      },
    },
    {
      id: "negative-branch-resistance",
      title: "Zero-impedance branch (R=0, X=0)",
      description: "Transmission branch specifies zero series impedance LineR = 0.0, LineX = 0.0 pu (PW3001)",
      category: "physics",
      code: "PW3001",
      anchor: {
        position: "before",
        fallbackRegex: /\}\s*\nDATA \(Load\b/,
        snippet: '  1 2 "2" 0.0 0.0\n',
      },
    },
    {
      id: "duplicate-bus-num",
      title: "Duplicate BusNum 1 in PowerWorld AUX",
      description: "Redeclares BusNum 1 inside DATA (Bus) section (PW2001)",
      category: "semantic",
      code: "PW2001",
      anchor: {
        position: "before",
        fallbackRegex: /\}\s*\nDATA \(Gen\b/,
        snippet: '  1 "DUP_BUS" 138.0 "NO"\n',
      },
    },
  ],

  pypsa: [
    {
      id: "duplicate-bus-name",
      title: "Duplicate PyPSA bus North",
      description: "Redeclares bus North with conflicting v_nom (PYPSA2001)",
      category: "semantic",
      code: "PYPSA2001",
      anchor: {
        position: "before",
        fallbackRegex: /\ngenerator\b/,
        snippet: "\nbus North v_nom=220",
      },
    },
    {
      id: "non-positive-vnom",
      title: "Negative nominal bus voltage",
      description: "Bus West defines non-positive v_nom=-110 kV (PYPSA3001)",
      category: "physics",
      code: "PYPSA3001",
      anchor: {
        position: "before",
        fallbackRegex: /\ngenerator\b/,
        snippet: "\nbus West v_nom=-110",
      },
    },
    {
      id: "dangling-generator-bus",
      title: "Generator on undefined bus MissingArea",
      description: "Generator G_FAULT references nonexistent bus MissingArea (PYPSA2002)",
      category: "topology",
      code: "PYPSA2002",
      anchor: {
        position: "before",
        fallbackRegex: /\nload\b/,
        snippet: "\ngenerator G_FAULT bus=MissingArea p_nom=100 marginal_cost=35.0",
      },
    },
    {
      id: "malformed-line-syntax",
      title: "Incomplete PyPSA line declaration",
      description: "Line statement omits bus1 and reactance value after x= (PYPSA1001)",
      category: "syntax",
      code: "PYPSA1001",
      anchor: {
        position: "after",
        snippet: "\nline BrokenLine bus0=North x=",
      },
    },
  ],

  rtds: [
    {
      id: "invalid-timestep",
      title: "Negative RTDS simulation time step",
      description: "Real-time TIME_STEP (-5e-6 s) must be strictly positive (RTDS1001)",
      category: "physics",
      code: "RTDS1001",
      anchor: {
        position: "replace-match",
        replacePattern: /^TIME_STEP\s+50e-6$/m,
        fallbackRegex: /^TIME_STEP\s+50e-6$/m,
        snippet: "TIME_STEP -5e-6",
      },
    },
    {
      id: "duplicate-component-name",
      title: "Duplicate RTDS component LOAD_3PH",
      description: "Redeclares component name LOAD_3PH in RSCAD draft (RTDS2001)",
      category: "semantic",
      code: "RTDS2001",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENT LOAD_3PH TYPE=RL_LOAD BUS=BUS_B P_MW=40.0 Q_MVAR=10.0",
      },
    },
    {
      id: "floating-component-nodes",
      title: "Component with no bus connections",
      description: "ORPHAN_CAP declares no BUS/FROM/TO nodes (RTDS2002)",
      category: "topology",
      code: "RTDS2002",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENT ORPHAN_CAP TYPE=SHUNT_CAP Q_MVAR=25.0",
      },
    },
    {
      id: "malformed-component-line",
      title: "Malformed RTDS COMPONENT record",
      description: "Missing TYPE identifier after TYPE= attribute (RTDS3001)",
      category: "syntax",
      code: "RTDS3001",
      anchor: {
        position: "after",
        snippet: "\nCOMPONENT BROKEN_COMP TYPE=",
      },
    },
  ],

  // ── Electronics, Analog/Mixed-Signal, RF & Optical (9) ──────────────────────

  spice: [
    {
      id: "negative-resistor",
      title: "Non-positive resistance value",
      description: "Passive resistor R_fault has negative value -100 Ohm (M7105)",
      category: "physics",
      code: "M7105",
      anchor: {
        cstNodeTypes: ["end_statement", "dot_end"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\.end\b/im,
        snippet: "R_fault in out -100\n",
      },
    },
    {
      id: "missing-model",
      title: "Unresolved semiconductor device model",
      description: "Diode D_fault references undefined model MISSING_DMOD (M7108)",
      category: "semantic",
      code: "M7108",
      anchor: {
        cstNodeTypes: ["end_statement", "dot_end"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\.end\b/im,
        snippet: "D_fault out 0 MISSING_DMOD\n",
      },
    },
    {
      id: "floating-node",
      title: "Floating isolated circuit node",
      description: "Resistor connects two nodes with no DC path to ground (M7101)",
      category: "topology",
      code: "M7101",
      anchor: {
        cstNodeTypes: ["end_statement", "dot_end"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\.end\b/im,
        snippet: "R_float floating_a floating_b 10k\n",
      },
    },
    {
      id: "duplicate-device",
      title: "Duplicate SPICE component name",
      description: "Redeclares resistor R1 in the same netlist scope (M7107)",
      category: "semantic",
      code: "M7107",
      anchor: {
        cstNodeTypes: ["end_statement", "dot_end"],
        occurrence: "last",
        position: "before",
        fallbackRegex: /^\s*\.end\b/im,
        snippet: "R1 out 0 4.7k\n",
      },
    },
  ],

  atopile: [
    {
      id: "duplicate-instance",
      title: "Duplicate component instance r1",
      description: "Redeclares Resistor instance r1 inside RCLowPass (A2001)",
      category: "semantic",
      code: "A2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*v1\.voltage\b/,
        snippet: "\n    r1 = new Resistor",
      },
    },
    {
      id: "unresolved-component-type",
      title: "Unresolved module/component type",
      description: "Instantiates undefined type NonExistentOpAmp (A2002)",
      category: "type",
      code: "A2002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*v1\.voltage\b/,
        snippet: "\n    u_fault = new NonExistentOpAmp",
      },
    },
    {
      id: "assert-constraint-violation",
      title: "Violated physical resistance assertion",
      description: "Asserts r1.resistance < 500ohm when assigned 1kohm (A3001)",
      category: "physics",
      code: "A3001",
      anchor: {
        position: "after",
        snippet: "\n    assert r1.resistance < 500ohm",
      },
    },
    {
      id: "malformed-connection-op",
      title: "Dangling atopile connection operator",
      description: "Direct connection ~ lacks target node or component (A1001)",
      category: "syntax",
      code: "A1001",
      anchor: {
        position: "after",
        snippet: "\n    vin ~",
      },
    },
  ],

  zener: [
    {
      id: "duplicate-component",
      title: "Duplicate Zener component R1",
      description: "Instantiates Resistor(name='R1') twice in the same module scope (Z2002)",
      category: "semantic",
      code: "Z2002",
      anchor: {
        position: "after",
        snippet:
          '\nResistor(name="R1", value="1k", P1=Power("VCC_3V3"), P2=Ground("GND"))\nResistor(name="R1", value="2k", P1=Power("VCC_3V3"), P2=Ground("GND"))',
      },
    },
    {
      id: "check-failed",
      title: "Failed Zener design check()",
      description: "Evaluates check(False, ...) violating Starlark hardware constraint (Z4001)",
      category: "physics",
      code: "Z4001",
      anchor: {
        position: "after",
        snippet: '\ncheck(False, "Supply rail voltage out of tolerance")',
      },
    },
    {
      id: "dangling-net",
      title: "Dangling Zener signal net",
      description: "Connects ORPHAN_NET to only a single resistor pin (Z4002)",
      category: "topology",
      code: "Z4002",
      anchor: {
        position: "after",
        snippet: '\nResistor(name="R_ORPHAN", value="10k", P1=Power("VCC_3V3"), P2=Net("ORPHAN_NET"))',
      },
    },
    {
      id: "syntax-error",
      title: "Malformed Zener Starlark call",
      description: "Introduces an unterminated component invocation syntax error (Z1001)",
      category: "syntax",
      code: "Z1001",
      anchor: {
        position: "after",
        snippet: '\nResistor(name="R_BROKEN", value=',
      },
    },
  ],

  kicad: [
    {
      id: "duplicate-refdes",
      title: "Duplicate PCB reference designator",
      description: "Reuses existing Reference C1 on a second capacitor footprint (K2001)",
      category: "semantic",
      code: "K2001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\)\s*$/,
        snippet:
          '\n  (footprint "Capacitor_SMD:C_0603_1608Metric" (layer "F.Cu") (at 90 50)\n    (property "Reference" "C1")\n    (property "Value" "100n")\n  )',
      },
    },
    {
      id: "missing-footprint",
      title: "PCB footprint missing Reference designator",
      description: "Capacitor footprint omits mandatory Reference property (K4001)",
      category: "semantic",
      code: "K4001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\)\s*$/,
        snippet:
          '\n  (footprint "Capacitor_SMD:C_0603_1608Metric" (layer "F.Cu") (at 110 50)\n    (property "Value" "100n")\n  )',
      },
    },
    {
      id: "unresolved-lib-symbol",
      title: "Trace segment references undeclared net ID",
      description: "Copper segment on F.Cu references undeclared net ID 9999 (K4002)",
      category: "type",
      code: "K4002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\)\s*$/,
        snippet: '\n  (segment (start 100 50) (end 120 50) (width 0.25) (layer "F.Cu") (net 9999))',
      },
    },
    {
      id: "unclosed-sexpr",
      title: "Unclosed KiCad S-expression",
      description: "Copper segment S-expression lacks closing parentheses (K1001)",
      category: "syntax",
      code: "K1001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\)\s*$/,
        snippet: "\n  (segment (start 110 60",
      },
    },
  ],

  "verilog-a": [
    {
      id: "undeclared-node",
      title: "Undeclared electrical node",
      description: "Branch contribution targets undefined node missing_node (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /\bendmodule\b/,
        position: "before",
        snippet: "  analog begin V(missing_node) <+ 5.0; end\n",
      },
    },
    {
      id: "unbounded-exponential",
      title: "Unbounded exp() in analog contribution",
      description: "Uses unsafe exp() instead of limexp() causing convergence overflow (M7604)",
      category: "physics",
      code: "M7604",
      anchor: {
        fallbackRegex: /\bendmodule\b/,
        position: "before",
        snippet: "  analog begin I(anode, cathode) <+ Is * exp(V(anode, cathode) / Vt); end\n",
      },
    },
    {
      id: "parameter-range-violation",
      title: "Parameter violates range bound (0:inf)",
      description: "Assigns -5.0 to series resistance constrained to (0:inf) (M7604)",
      category: "physics",
      code: "M7604",
      anchor: {
        fallbackRegex: /\banalog\s+begin\b/,
        position: "before",
        snippet: "  parameter real Rs_fault = -5.0 from (0:inf);\n",
      },
    },
    {
      id: "unclosed-analog",
      title: "Unclosed analog begin block",
      description: "Missing end keyword before endmodule (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /\bendmodule\b/,
        position: "before",
        snippet: "  analog begin I(anode, cathode) <+ 0.0;\n",
      },
    },
  ],

  ibis: [
    {
      id: "missing-pin-model-binding",
      title: "Pin references undefined IBIS [Model]",
      description: "Pin B1 binds to undeclared model Undefined_IBIS_Model (8305)",
      category: "semantic",
      code: "8305",
      anchor: {
        position: "before",
        fallbackRegex: /\n\n\[Model\]/,
        snippet: "\nB1    TX_CLK        Undefined_IBIS_Model  85m     1.1n    0.4p",
      },
    },
    {
      id: "negative-package-parasitic",
      title: "Negative package parasitic resistance",
      description: "Package R_pkg specifies non-physical negative resistance -95.0m (8321)",
      category: "physics",
      code: "8321",
      anchor: {
        position: "replace-match",
        replacePattern: /^R_pkg\s+95\.0m/m,
        fallbackRegex: /^R_pkg\s+95\.0m/m,
        snippet: "R_pkg        -95.0m",
      },
    },
    {
      id: "inverted-voltage-range",
      title: "Inverted [Voltage Range] min > max",
      description: "Model Broken_Range_IO has min voltage 1.20V exceeding max 0.70V (8317)",
      category: "physics",
      code: "8317",
      anchor: {
        position: "after",
        snippet:
          "\n\n[Model] Broken_Range_IO\nModel_type Output\nC_comp 0.50p 0.40p 0.60p\n[Voltage Range] 0.85V 1.20V 0.70V",
      },
    },
    {
      id: "malformed-section-header",
      title: "Unclosed IBIS section bracket",
      description: "Malformed [Pullup keyword missing closing square bracket (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n[Pullup\n-1.0V  10.0mA",
      },
    },
  ],

  touchstone: [
    {
      id: "negative-ref-impedance",
      title: "Negative port reference impedance",
      description: "Option line specifies non-positive reference resistance R -50 (8309)",
      category: "physics",
      code: "8309",
      anchor: {
        position: "replace-match",
        replacePattern: /^# GHz S MA R 50$/m,
        fallbackRegex: /^# GHz S MA R 50$/m,
        snippet: "# GHz S MA R -50",
      },
    },
    {
      id: "passivity-violation",
      title: "Non-passive S21 gain (> 1.0)",
      description: "Passive bandpass filter exhibits |S21| = 1.15 violating passivity (8301)",
      category: "physics",
      code: "8301",
      anchor: {
        position: "after",
        snippet: "\n4.50    0.85  150.0    1.15 -140.0    1.15 -140.0    0.85  150.0",
      },
    },
    {
      id: "non-monotonic-frequency",
      title: "Non-monotonic frequency sweep",
      description: "Frequency point 3.80 GHz decreases after 4.00 GHz (8304)",
      category: "semantic",
      code: "8304",
      anchor: {
        position: "after",
        snippet: "\n3.80    0.92  160.0    0.16 -130.0    0.16 -130.0    0.92  160.0",
      },
    },
    {
      id: "incomplete-matrix-row",
      title: "Incomplete 2-port S-parameter row",
      description: "Row at 5.00 GHz omits S12 and S22 complex pairs (8308)",
      category: "syntax",
      code: "8308",
      anchor: {
        position: "after",
        snippet: "\n5.00    0.97  180.0    0.10",
      },
    },
  ],

  optical: [
    {
      id: "osnr-margin-exhausted",
      title: "Exhausted channel OSNR margin",
      description: "Service requires 95.0 dB OSNR exceeding link GSNR budget (1001)",
      category: "physics",
      code: "1001",
      anchor: {
        position: "after",
        fallbackRegex: /"network-name":\s*"[^"]*",/,
        snippet:
          '\n  "services": [\n    {\n      "service-name": "SVC-OSNR-FAIL",\n      "from": "ROADM-NYC",\n      "to": "ROADM-BOS",\n      "frequency-thz": 193.20,\n      "required-osnr-db": 95.0\n    }\n  ],',
      },
    },
    {
      id: "roadm-wavelength-contention",
      title: "ROADM colorless wavelength contention",
      description: "Two channels at 193.10 THz contend at non-contentionless ROADM-NYC SRG (1004)",
      category: "topology",
      code: "1004",
      anchor: {
        position: "before",
        fallbackRegex: /"links":\s*\[/,
        snippet:
          '"channels": [\n    {\n      "id": "CH-CONTEND-A",\n      "from": "ROADM-NYC",\n      "to": "ROADM-BOS",\n      "frequency-thz": 193.10\n    },\n    {\n      "id": "CH-CONTEND-B",\n      "from": "ROADM-NYC",\n      "to": "ILA-HARTFORD",\n      "frequency-thz": 193.10\n    }\n  ],\n  ',
      },
    },
    {
      id: "duplicate-wavelength-drop",
      title: "Duplicate drop wavelength at ROADM-NYC",
      description: "Two incoming channels drop at 194.50 THz on ROADM-NYC SRG (1004)",
      category: "semantic",
      code: "1004",
      anchor: {
        position: "before",
        fallbackRegex: /\n\}\s*$/,
        snippet:
          ',\n  "channels": [\n    {\n      "id": "CH-DROP-1",\n      "from": "ROADM-BOS",\n      "to": "ROADM-NYC",\n      "frequency-thz": 194.50\n    },\n    {\n      "id": "CH-DROP-2",\n      "from": "ILA-HARTFORD",\n      "to": "ROADM-NYC",\n      "frequency-thz": 194.50\n    }\n  ]',
      },
    },
  ],

  ran: [
    {
      id: "out-of-bounds-downtilt",
      title: "Negative electrical downtilt",
      description: "Electrical downtilt -25.0 deg violates [0.0, 16.0] deg bounds (2005)",
      category: "physics",
      code: "2005",
      anchor: {
        position: "replace-match",
        replacePattern: /^DTILTE:\s*2\.0$/m,
        fallbackRegex: /^DTILTE:\s*2\.0$/m,
        snippet: "DTILTE: -25.0",
      },
    },
    {
      id: "excessive-positive-downtilt",
      title: "Excessive positive electrical downtilt",
      description: "Electrical downtilt 42.0 deg exceeds 16.0 deg physical ceiling (2005)",
      category: "physics",
      code: "2005",
      anchor: {
        position: "after",
        snippet: "\nDTILTE: 42.0",
      },
    },
    {
      id: "oversized-downtilt-override",
      title: "Out-of-bounds azimuth-section downtilt",
      description: "Overrides DTILTE to 28.5 deg exceeding [0.0, 16.0] deg range (2005)",
      category: "semantic",
      code: "2005",
      anchor: {
        position: "before",
        fallbackRegex: /\nNOAVAL:/,
        snippet: "\nDTILTE: 28.5",
      },
    },
    {
      id: "extreme-negative-downtilt",
      title: "Out-of-bounds elevation-section downtilt",
      description: "Overrides DTILTE to -12.0 deg below 0.0 deg minimum (2005)",
      category: "physics",
      code: "2005",
      anchor: {
        position: "before",
        fallbackRegex: /\nNOEVAL:/,
        snippet: "\nDTILTE: -12.0",
      },
    },
  ],

  fiber: [
    {
      id: "unresolved-node-reference",
      title: "Feeder cable to nonexistent structure",
      description: "LineString feature references undefined node MISSING_ONT_999 (FIBER1002)",
      category: "topology",
      code: "FIBER1002",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\]\s*\n\}/,
        snippet:
          ',\n    {\n      "type": "Feature",\n      "geometry": { "type": "LineString", "coordinates": [[-73.975, 40.755], [-73.965, 40.76]] },\n      "properties": {\n        "id": "CABLE-ORPHAN",\n        "name": "Broken Drop Cable",\n        "from": "FST_LEXINGTON",\n        "to": "MISSING_ONT_999",\n        "strands": 24,\n        "standard": "TIA-598-D"\n      }\n    }',
      },
    },
    {
      id: "invalid-strand-count",
      title: "Invalid zero-strand fiber cable",
      description: "Fiber cable declares strands=0 violating TIA-598-D counts (FIBER1004)",
      category: "physics",
      code: "FIBER1004",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\]\s*\n\}/,
        snippet:
          ',\n    {\n      "type": "Feature",\n      "geometry": { "type": "LineString", "coordinates": [[-73.9851, 40.7488], [-73.975, 40.755]] },\n      "properties": {\n        "id": "CABLE-ZERO-STRANDS",\n        "name": "Invalid Zero-Strand Duct",\n        "from": "CO_MIDTOWN",\n        "to": "FST_LEXINGTON",\n        "strands": 0,\n        "standard": "TIA-598-D"\n      }\n    }',
      },
    },
    {
      id: "invalid-coordinates",
      title: "Out-of-bounds GeoJSON coordinates",
      description: "Structure MH_OUT_OF_BOUNDS specifies [250.0, 95.0] outside WGS84 limits (FIBER1006)",
      category: "physics",
      code: "FIBER1006",
      anchor: {
        position: "before",
        fallbackRegex: /\n\s*\]\s*\n\}/,
        snippet:
          ',\n    {\n      "type": "Feature",\n      "geometry": { "type": "Point", "coordinates": [250.0, 95.0] },\n      "properties": { "id": "MH_OUT_OF_BOUNDS", "name": "Invalid Coordinates", "node-type": "manhole" }\n    }',
      },
    },
    {
      id: "malformed-geojson-feature",
      title: "Unclosed GeoJSON property block",
      description: "Appends unclosed JSON object before FeatureCollection end (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "before",
        fallbackRegex: /\n\}\s*$/,
        snippet: ',\n  "corrupt-crs": { "type": ',
      },
    },
  ],
};
