// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Multi-fault catalog entries for the 5 missing alpha/core AEC, heritage ontology,
 * linguistic treebank, scholarly text, and music notation languages
 * (`ifc`, `cidoc-crm`, `conllu`, `tei`, `mei`).
 */
export const ALPHA_AND_CORE_EXTRAS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  ifc: [
    {
      id: "dangling-entity-ref",
      title: "Dangling IFC entity reference",
      description: "Adds an IFCWALL referencing nonexistent owner history #99999 (M2001)",
      category: "topology",
      code: "M2001",
      anchor: {
        fallbackRegex: /ENDSEC;\s*(?=END-ISO-10303-21;)/,
        position: "before",
        snippet: "#9901=IFCWALL('2O2Fr$t4X7Zf8NOew3FLOH',#99999,'FaultWall',$,$,#99998,$,'FAULT');\n",
      },
    },
    {
      id: "unsupported-ifc-schema",
      title: "Unsupported IFC schema & duplicate ID",
      description: "Declares duplicate #1 entity with negative wall height violating IFC4 bounds (M1005)",
      category: "semantic",
      code: "M1005",
      anchor: {
        fallbackRegex: /ENDSEC;\s*(?=END-ISO-10303-21;)/,
        position: "before",
        snippet: "#1=IFCEXTRUDEDAREASOLID(#10,$,#15,-250.0);\n",
      },
    },
    {
      id: "ifc-syntax-error",
      title: "Malformed STEP/IFC entity record",
      description: "Injects an unterminated STEP entity invocation missing closing paren and semicolon (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /ENDSEC;\s*(?=END-ISO-10303-21;)/,
        position: "before",
        snippet: "#9902=IFCSLAB('UNCLOSED_STEP_ENTITY',#2\n",
      },
    },
  ],

  "cidoc-crm": [
    {
      id: "unknown-crm-class",
      title: "Unknown CIDOC-CRM entity class",
      description: "Declares an entity with invalid CRM class E999_NonExistent_Entity (CRM2001)",
      category: "type",
      code: "CRM2001",
      anchor: {
        position: "after",
        snippet: '\nentity fault_artifact : E999_NonExistent_Entity {\n  label: "Unknown Class Artifact";\n}',
      },
    },
    {
      id: "undefined-entity-triple",
      title: "Undefined entity & domain mismatch in triple",
      description: "Emits a P108_has_produced triple referencing undeclared entity ghost_workshop (CRM2003)",
      category: "semantic",
      code: "CRM2003",
      anchor: {
        position: "after",
        snippet: "\ntriple ghost_workshop P108_has_produced missing_sculpture;",
      },
    },
    {
      id: "crm-parse-error",
      title: "Malformed CIDOC-CRM entity block",
      description: "Appends an unclosed CIDOC-CRM entity block missing its closing brace (CRM1001)",
      category: "syntax",
      code: "CRM1001",
      anchor: {
        position: "after",
        snippet: '\nentity broken_crm : E21_Person {\n  label: "Unterminated"',
      },
    },
  ],

  conllu: [
    {
      id: "head-out-of-range",
      title: "CoNLL-U HEAD index out of range",
      description: "Adds a token whose HEAD=99 exceeds sentence length, creating a broken dependency tree (C3001)",
      category: "topology",
      code: "C3001",
      anchor: {
        position: "after",
        snippet: "\n1\tFaultToken\tfault\tNOUN\tNN\tNumber=Sing\t99\tnsubj\t_\t_",
      },
    },
    {
      id: "invalid-upos-tag",
      title: "Invalid Universal POS tag",
      description: "Uses invalid UPOS tag BOGUS_POS violating Universal Dependencies tagset (C2002)",
      category: "type",
      code: "C2002",
      anchor: {
        position: "after",
        snippet: "\n2\tbadpos\tbadpos\tBOGUS_POS\tXX\t_\t0\troot\t_\t_",
      },
    },
    {
      id: "wrong-column-count",
      title: "Malformed CoNLL-U column count",
      description: "Appends a CoNLL-U row with only 4 tab-separated columns instead of 10 (C2001)",
      category: "syntax",
      code: "C2001",
      anchor: {
        position: "after",
        snippet: "\n3\tbroken\tcolumns\tNOUN",
      },
    },
  ],

  tei: [
    {
      id: "undeclared-witness",
      title: "Undeclared TEI witness reference",
      description: "Adds a critical apparatus <rdg> pointing to undeclared witness #wit_missing (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <div type="fault-apparatus"><p><app><rdg wit="#wit_missing">lacuna</rdg></app></p></div>\n',
      },
    },
    {
      id: "broken-pointer-ref",
      title: "Broken TEI internal XML pointer",
      description: "Injects a <placeName> with dangling xml:id target #nonexistent_locus (M2002)",
      category: "topology",
      code: "M2002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <note><placeName ref="#nonexistent_locus">Unresolved Locus</placeName></note>\n',
      },
    },
    {
      id: "mismatched-tei-tag",
      title: "Malformed unclosed TEI element",
      description: "Injects an unclosed <ab> TEI element causing XML tag mismatch (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <ab xml:id="unclosed_tei_block">broken\n',
      },
    },
  ],

  mei: [
    {
      id: "invalid-pname-oct",
      title: "Invalid MEI pitch name and octave",
      description: "Injects a <note> with invalid pitch pname='z' and negative octave oct='-2' (MEI2001)",
      category: "type",
      code: "MEI2001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <measure n="99"><staff n="1"><layer n="1"><note pname="z" oct="-2" dur="4"/></layer></staff></measure>\n',
      },
    },
    {
      id: "measure-duration-mismatch",
      title: "MEI measure duration mismatch",
      description: "Injects a 4/4 measure containing 7 quarter beats violating meter capacity (MEI3002)",
      category: "semantic",
      code: "MEI3002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <measure n="100"><staff n="1"><layer n="1"><note pname="c" oct="4" dur="1"/><note pname="d" oct="4" dur="2"/><note pname="e" oct="4" dur="4"/></layer></staff></measure>\n',
      },
    },
    {
      id: "mei-mismatched-tag",
      title: "Malformed unclosed MEI element",
      description: "Injects an unclosed <note> element inside MEI score markup (MEI1002)",
      category: "syntax",
      code: "MEI1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <note pname="c" oct="4" dur="4">\n',
      },
    },
  ],
};
