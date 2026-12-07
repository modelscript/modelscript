// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Multi-fault catalog entries for the 25 missing geospatial/HBIM, music encoding,
 * corpus linguistics, overlapping markup, archival/bibliographic, chronology,
 * archaeology, and IIIF/Linked Places languages.
 */
export const HUMANITIES_AND_SPATIAL_EXTRAS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  citygml: [
    {
      id: "negative-measured-height",
      title: "Negative CityGML building measuredHeight",
      description: "Injects a Building with negative <bldg:measuredHeight>-25.0</bldg:measuredHeight> (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <cityObjectMember><bldg:Building gml:id="BLDG_NEG_HEIGHT"><bldg:measuredHeight uom="m">-25.0</bldg:measuredHeight></bldg:Building></cityObjectMember>\n',
      },
    },
    {
      id: "unclosed-linear-ring",
      title: "Unclosed GML LinearRing & invalid posList",
      description: "Injects a gml:LinearRing whose final coordinate does not match its start vertex (M4001)",
      category: "topology",
      code: "M4001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <gml:LinearRing><gml:posList srsDimension="3">0 0 0 10 0 0 10 10 0 5 5 0</gml:posList></gml:LinearRing>\n',
      },
    },
    {
      id: "mismatched-citygml-tag",
      title: "Malformed unclosed CityGML element",
      description: "Injects an unclosed <bldg:Building> XML element (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <bldg:Building gml:id="BLDG_UNCLOSED">\n',
      },
    },
  ],

  abc: [
    {
      id: "invalid-meter",
      title: "Invalid ABC time signature M:",
      description: "Injects a malformed meter M:4/0 with zero denominator (ABC2002)",
      category: "type",
      code: "ABC2002",
      anchor: {
        position: "after",
        snippet: "\nM:4/0",
      },
    },
    {
      id: "bar-duration-mismatch",
      title: "ABC bar duration mismatch",
      description: "Appends a 4/4 measure containing 6 quarter-note beats violating meter (ABC3001)",
      category: "semantic",
      code: "ABC3001",
      anchor: {
        position: "after",
        snippet: "\n|C2 D2 E2 F2 G2 A2|",
      },
    },
    {
      id: "abc-parse-error",
      title: "Malformed ABC tune notation",
      description: "Appends an unclosed chord bracket and invalid pitch token (ABC1001)",
      category: "syntax",
      code: "ABC1001",
      anchor: {
        position: "after",
        snippet: "\n|[CEG_BROKEN",
      },
    },
  ],

  humdrum: [
    {
      id: "inconsistent-spine-count",
      title: "Inconsistent Humdrum spine column count",
      description: "Inserts a 3-column data record in a 2-spine **kern file (H2001)",
      category: "topology",
      code: "H2001",
      anchor: {
        fallbackRegex: /^\*-\s*\*-/m,
        position: "before",
        snippet: "4C\t4e\t4g\n",
      },
    },
    {
      id: "invalid-kern-token",
      title: "Invalid Humdrum **kern pitch/duration token",
      description: "Inserts an invalid **kern token '99Z#' violating pitch-duration syntax (H3001)",
      category: "type",
      code: "H3001",
      anchor: {
        fallbackRegex: /^\*-\s*\*-/m,
        position: "before",
        snippet: "99Z#\t4g\n",
      },
    },
    {
      id: "missing-spine-terminator",
      title: "Missing Humdrum spine terminator",
      description: "Appends an unterminated trailing spine block missing *- terminators (H2002)",
      category: "syntax",
      code: "H2002",
      anchor: {
        position: "after",
        snippet: "\n**kern\t**kern\n=99\t=99\n4C\t4e",
      },
    },
  ],

  lilypond: [
    {
      id: "invalid-pitch-duration",
      title: "Invalid LilyPond pitch/duration token",
      description: "Inserts a staff block inside \\score with illegal duration 'c33' (not a power of two) (LY3001)",
      category: "type",
      code: "LY3001",
      anchor: {
        fallbackRegex: /[ \t]*\\layout\s*\{/,
        position: "before",
        snippet: "  \\new Staff { \\relative c' { c33 d4 e4 f4 } }\n",
      },
    },
    {
      id: "bar-duration-mismatch",
      title: "LilyPond barcheck duration mismatch",
      description: "Inserts a 4/4 staff inside \\score with premature barcheck '|' after only 2 beats (LY3002)",
      category: "semantic",
      code: "LY3002",
      anchor: {
        fallbackRegex: /[ \t]*\\layout\s*\{/,
        position: "before",
        snippet: "  \\new Staff { \\time 4/4 c4 d4 | e1 }\n",
      },
    },
    {
      id: "unclosed-block",
      title: "Unclosed LilyPond brace block",
      description: "Appends an unclosed \\score block missing its closing '}' brace (LY1002)",
      category: "syntax",
      code: "LY1002",
      anchor: {
        position: "after",
        snippet: "\n\\score { \\new Staff { c4 d4 e4 f4 }",
      },
    },
  ],

  musicxml: [
    {
      id: "invalid-step-octave",
      title: "Invalid MusicXML pitch step & octave",
      description: "Injects a <note> with invalid pitch step 'Z' and negative octave -3 (MXML2002)",
      category: "type",
      code: "MXML2002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <part id="P1"><measure number="99"><note><pitch><step>Z</step><octave>-3</octave></pitch><duration>2</duration><type>quarter</type></note></measure></part>\n',
      },
    },
    {
      id: "undeclared-part",
      title: "Undeclared MusicXML part identifier",
      description: "References part id='P_MISSING' absent from <part-list> (MXML2001)",
      category: "semantic",
      code: "MXML2001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <part id="P_MISSING"><measure number="1"><note><rest/><duration>4</duration></note></measure></part>\n',
      },
    },
    {
      id: "musicxml-mismatched-tag",
      title: "Malformed unclosed MusicXML element",
      description: "Injects an unclosed <note> XML tag inside MusicXML score (MXML1002)",
      category: "syntax",
      code: "MXML1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <note><pitch><step>C</step><octave>4</octave></pitch>\n",
      },
    },
  ],

  annisql: [
    {
      id: "undefined-node-ref",
      title: "Undefined AQL node reference #99",
      description: "Adds dominance constraint #99 > #1 referencing nonexistent node #99 (AQL2001)",
      category: "semantic",
      code: "AQL2001",
      anchor: {
        position: "after",
        snippet: "\n& #99 > #1",
      },
    },
    {
      id: "invalid-regex",
      title: "Malformed AQL regex literal",
      description: "Appends an unclosed regex node constraint tok=/[unclosed_class (AQL3001)",
      category: "type",
      code: "AQL3001",
      anchor: {
        position: "after",
        snippet: "\n& tok=/[unclosed_aql_regex/",
      },
    },
    {
      id: "annisql-parse-error",
      title: "Malformed AQL operator syntax",
      description: "Appends an invalid AQL relation operator sequence '>>>' (AQL1001)",
      category: "syntax",
      code: "AQL1001",
      anchor: {
        position: "after",
        snippet: "\n& #1 >>> ???",
      },
    },
  ],

  cqp: [
    {
      id: "invalid-quantifier",
      title: "Inverted CQP repetition quantifier",
      description: "Specifies invalid repetition quantifier {5,1} where min > max (CQP3002)",
      category: "type",
      code: "CQP3002",
      anchor: {
        position: "after",
        snippet: '\n[pos="NOUN"]{5,1};',
      },
    },
    {
      id: "invalid-regex",
      title: "Invalid CQP attribute regex",
      description: "Uses an unbalanced character class in CQP token pattern (CQP3001)",
      category: "semantic",
      code: "CQP3001",
      anchor: {
        position: "after",
        snippet: '\n[word="[unclosed_cqp"];',
      },
    },
    {
      id: "cqp-parse-error",
      title: "Malformed CQP query bracket",
      description: "Appends an unclosed CQP attribute bracket expression (CQP1001)",
      category: "syntax",
      code: "CQP1001",
      anchor: {
        position: "after",
        snippet: '\n[pos="VERB" &',
      },
    },
  ],

  cldf: [
    {
      id: "invalid-foreign-key",
      title: "Dangling CLDF CSVW foreign key",
      description: "Adds a foreignKey referencing nonexistent table 'missing_languages.csv' (CLDF3001)",
      category: "topology",
      code: "CLDF3001",
      anchor: {
        fallbackRegex: /"foreignKeys"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n          { "columnReference": "Language_ID", "reference": { "resource": "missing_languages.csv", "columnReference": "ID" } },',
      },
    },
    {
      id: "missing-conforms-to",
      title: "Invalid CLDF conformsTo ontology URI",
      description: "Replaces dc:conformsTo with an unknown profile URI violating CLDF ontology (CLDF2002)",
      category: "semantic",
      code: "CLDF2002",
      anchor: {
        position: "replace-match",
        replacePattern: /"dc:conformsTo"\s*:\s*"[^"]*"/,
        fallbackRegex: /"dc:conformsTo"\s*:\s*"[^"]*"/,
        snippet: '"dc:conformsTo": "http://invalid.example.org/UnknownModule"',
      },
    },
    {
      id: "cldf-parse-error",
      title: "Malformed CLDF JSON token",
      description: "Injects an unclosed JSON array breaking CSVW/CLDF JSON parsing (CLDF1001)",
      category: "syntax",
      code: "CLDF1001",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: ',\n  "_broken_cldf": [1, 2,\n',
      },
    },
  ],

  elan: [
    {
      id: "undefined-time-slot",
      title: "Undefined ELAN TIME_SLOT reference",
      description: "Adds an ALIGNABLE_ANNOTATION referencing nonexistent ts999 time slot (ELAN2001)",
      category: "semantic",
      code: "ELAN2001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <TIER LINGUISTIC_TYPE_REF="default-lt" TIER_ID="fault_tier"><ANNOTATION><ALIGNABLE_ANNOTATION ANNOTATION_ID="a999" TIME_SLOT_REF1="ts1" TIME_SLOT_REF2="ts999"><ANNOTATION_VALUE>dangling</ANNOTATION_VALUE></ALIGNABLE_ANNOTATION></ANNOTATION></TIER>\n',
      },
    },
    {
      id: "inverted-time-interval",
      title: "Inverted ELAN annotation time interval",
      description: "Adds an ALIGNABLE_ANNOTATION whose start TIME_SLOT_REF1 exceeds TIME_SLOT_REF2 (ELAN3001)",
      category: "physics",
      code: "ELAN3001",
      anchor: {
        cstNodeTypes: ["Element", "element"],
        cstNodeTextPattern: /<\/ANNOTATION_DOCUMENT>\s*$/,
        occurrence: "first",
        position: "before-close",
        fallbackRegex: /<\/ANNOTATION_DOCUMENT>/,
        snippet:
          '  <TIER LINGUISTIC_TYPE_REF="utterance-lt" TIER_ID="fault_tier_inverted"><ANNOTATION><ALIGNABLE_ANNOTATION ANNOTATION_ID="a998" TIME_SLOT_REF1="ts2" TIME_SLOT_REF2="ts1"><ANNOTATION_VALUE>inverted</ANNOTATION_VALUE></ALIGNABLE_ANNOTATION></ANNOTATION></TIER>\n',
      },
    },
    {
      id: "elan-mismatched-tag",
      title: "Malformed unclosed ELAN XML element",
      description: "Injects an unclosed <TIER> XML element in ELAN .eaf document (ELAN1002)",
      category: "syntax",
      code: "ELAN1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <TIER LINGUISTIC_TYPE_REF="default-lt" TIER_ID="broken_tier">\n',
      },
    },
  ],

  textgrid: [
    {
      id: "invalid-bounds",
      title: "Inverted Praat TextGrid interval bounds",
      description: "Appends an interval with xmin (2.50) exceeding xmax (1.10) (TG2001)",
      category: "physics",
      code: "TG2001",
      anchor: {
        position: "after",
        snippet:
          '\n        intervals [99]:\n            xmin = 2.50\n            xmax = 1.10\n            text = "inverted"',
      },
    },
    {
      id: "tier-out-of-bounds",
      title: "TextGrid interval exceeds tier xmax",
      description: "Appends an interval ending at 99.0 s beyond declared TextGrid xmax (TG2002)",
      category: "semantic",
      code: "TG2002",
      anchor: {
        position: "after",
        snippet:
          '\n        intervals [100]:\n            xmin = 50.0\n            xmax = 99.0\n            text = "out_of_bounds"',
      },
    },
    {
      id: "textgrid-parse-error",
      title: "Malformed TextGrid interval header",
      description: "Appends an unclosed TextGrid interval record missing closing bracket (TG1001)",
      category: "syntax",
      code: "TG1001",
      anchor: {
        position: "after",
        snippet: "\n        intervals [BROKEN_INDEX",
      },
    },
  ],

  ontolex: [
    {
      id: "undefined-lexicon-ref",
      title: "Undefined OntoLex lexicon reference",
      description: "Declares lexical entry referencing nonexistent lexicon missing_lexicon (ONT2003)",
      category: "semantic",
      code: "ONT2003",
      anchor: {
        position: "after",
        snippet: '\nentry fault_entry {\n  lexicon: missing_lexicon;\n  canonical: "word"@en;\n}',
      },
    },
    {
      id: "invalid-bcp47-tag",
      title: "Invalid BCP-47 language tag in OntoLex",
      description: "Uses malformed language tag @invalid_lang_999 on canonical form (ONT3001)",
      category: "type",
      code: "ONT3001",
      anchor: {
        position: "after",
        snippet: '\nentry bad_bcp47 {\n  lexicon: en_lex;\n  canonical: "bad"@invalid_lang_999;\n}',
      },
    },
    {
      id: "ontolex-parse-error",
      title: "Malformed unclosed OntoLex entry",
      description: "Appends an unclosed OntoLex entry block missing closing '}' brace (ONT1001)",
      category: "syntax",
      code: "ONT1001",
      anchor: {
        position: "after",
        snippet: '\nentry broken_lex_entry {\n  pos: "noun";',
      },
    },
  ],

  lmnl: [
    {
      id: "mismatched-lmnl-tag",
      title: "Mismatched LMNL range opener/closer",
      description: "Opens LMNL range [verse} and closes it with mismatched {stanza] (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n[verse}mismatched range{stanza]",
      },
    },
    {
      id: "unclosed-lmnl-tag",
      title: "Unclosed LMNL range element",
      description: "Opens LMNL range [unclosed_gloss} without a matching closing tag (M2001)",
      category: "topology",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n[unclosed_gloss}orphaned range text",
      },
    },
    {
      id: "malformed-lmnl-annotation",
      title: "Malformed LMNL annotation syntax",
      description: "Appends an LMNL tag with broken annotation delimiters (M2003)",
      category: "syntax",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\n[broken_ann [key=???",
      },
    },
  ],

  tagml: [
    {
      id: "mismatched-layer",
      title: "Mismatched TAGML layer tag",
      description: "Opens [p+syntax> and closes with mismatched layer <p+verse] (M2003)",
      category: "topology",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\n[p+syntax>layer mismatch<p+verse]",
      },
    },
    {
      id: "unclosed-tagml-tag",
      title: "Unclosed TAGML markup range",
      description: "Opens a TAGML range [note+editorial> without closing <note] (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n[note+editorial>unclosed editorial layer",
      },
    },
    {
      id: "tagml-parse-error",
      title: "Malformed TAGML milestone syntax",
      description: "Appends a malformed TAGML tag missing its closing '>' delimiter (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: '\n[broken_tag @id="missing_close"',
      },
    },
  ],

  cts: [
    {
      id: "malformed-cts-urn",
      title: "Malformed CTS passage URN",
      description: "Appends a #!ctsdata line with invalid URN lacking urn:cts: namespace (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nbad_urn:greekLit:tlg0012:1.99#Corrupt URN line",
      },
    },
    {
      id: "duplicate-passage-urn",
      title: "Duplicate CTS passage URN",
      description: "Appends a duplicate CTS passage URN reusing Iliad 1.1 (M3002)",
      category: "semantic",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nurn:cts:greekLit:tlg0012.tlg001.msA:1.1#Duplicate passage entry",
      },
    },
    {
      id: "cts-syntax-error",
      title: "Malformed CEX data row",
      description: "Appends a #!ctsdata line missing the mandatory '#' column separator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nurn:cts:greekLit:tlg0012.tlg001.msA:1.999_MISSING_HASH_SEPARATOR",
      },
    },
  ],

  bibtex: [
    {
      id: "undefined-macro",
      title: "Undefined BibTeX @string macro",
      description: "References undefined BibTeX macro journal = unknown_journal_macro (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet:
          "\n@article{fault_macro_2026,\n  author = {Smith, A.},\n  title = {Fault Macro},\n  journal = unknown_journal_macro,\n  year = 2026\n}",
      },
    },
    {
      id: "invalid-year-or-edtf",
      title: "Invalid BibTeX year & missing required field",
      description: "Declares @book entry with non-numeric year and missing title field (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\n@book{fault_year_book,\n  author = {Doe, J.},\n  year = {NOT_A_YEAR}\n}",
      },
    },
    {
      id: "bibtex-parse-error",
      title: "Unclosed BibTeX entry brace",
      description: "Appends a BibTeX entry missing its closing '}' brace (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n@misc{broken_bibtex,\n  title = {Unterminated entry}",
      },
    },
  ],

  ris: [
    {
      id: "invalid-year",
      title: "Invalid RIS publication year",
      description: "Appends a RIS record with malformed non-numeric PY year field (M3003)",
      category: "type",
      code: "M3003",
      anchor: {
        position: "after",
        snippet: "\nTY  - JOUR\nTI  - Bad Year Entry\nPY  - ABCD//\nER  -",
      },
    },
    {
      id: "missing-er",
      title: "Missing RIS end-of-record ER tag",
      description: "Appends a RIS record omitting its mandatory closing 'ER  -' tag (M3002)",
      category: "semantic",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nTY  - BOOK\nTI  - Unterminated RIS Record\nPY  - 2026",
      },
    },
    {
      id: "malformed-tag-line",
      title: "Malformed RIS tag-delimiter line",
      description: "Appends a RIS line violating the 'XX  - value' tag format (M2001)",
      category: "syntax",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nBADTAG_NO_DASH value",
      },
    },
  ],

  mods: [
    {
      id: "invalid-role-term",
      title: "Invalid MARC relator roleTerm",
      description: "Injects a <roleTerm> with invalid MARC relator code 'zzz_invalid' (M4001)",
      category: "type",
      code: "M4001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet:
          '  <name type="personal"><namePart>Unknown</namePart><role><roleTerm type="code" authority="marcrelator">zzz_invalid</roleTerm></role></name>\n',
      },
    },
    {
      id: "missing-title",
      title: "Empty MODS titleInfo element",
      description: "Injects a <titleInfo> block lacking a required <title> child (M3002)",
      category: "semantic",
      code: "M3002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <titleInfo><subTitle>Missing Main Title</subTitle></titleInfo>\n",
      },
    },
    {
      id: "mods-mismatched-tag",
      title: "Malformed unclosed MODS element",
      description: "Injects an unclosed <originInfo> element in MODS XML (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <originInfo><dateIssued>2026</dateIssued>\n",
      },
    },
  ],

  "eac-cpf": [
    {
      id: "invalid-entity-type",
      title: "Invalid EAC-CPF entityType",
      description: "Injects an <identity> with invalid entityType 'alien_artifact' (M4001)",
      category: "type",
      code: "M4001",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <cpfDescription><identity><entityType>alien_artifact</entityType></identity></cpfDescription>\n",
      },
    },
    {
      id: "missing-identity",
      title: "EAC-CPF cpfDescription missing identity",
      description: "Injects a <cpfDescription> block omitting required <identity> child (M3003)",
      category: "semantic",
      code: "M3003",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <cpfDescription><description><existDates/></description></cpfDescription>\n",
      },
    },
    {
      id: "eac-mismatched-tag",
      title: "Malformed unclosed EAC-CPF element",
      description: "Injects an unclosed <nameEntry> element in EAC-CPF XML (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: "  <nameEntry><part>Unclosed</part>\n",
      },
    },
  ],

  ead3: [
    {
      id: "missing-unittitle",
      title: "EAD3 archival <did> missing unittitle",
      description: "Injects a <c> archival component whose <did> omits required <unittitle> (M3004)",
      category: "semantic",
      code: "M3004",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <c level="item"><did><unitid>MS-999</unitid></did></c>\n',
      },
    },
    {
      id: "missing-did",
      title: "EAD3 component missing <did>",
      description: "Injects an archival <c level='series'> element lacking descriptive <did> (M3003)",
      category: "topology",
      code: "M3003",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <c level="series"><scopecontent><p>Missing did</p></scopecontent></c>\n',
      },
    },
    {
      id: "ead3-mismatched-tag",
      title: "Malformed unclosed EAD3 element",
      description: "Injects an unclosed <c> archival component tag in EAD3 XML (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        fallbackRegex: /<\/[A-Za-z_][\w:.-]*>\s*$/,
        position: "before",
        snippet: '  <c level="file"><did><unittitle>Broken Component</unittitle></did>\n',
      },
    },
  ],

  edtf: [
    {
      id: "inverted-interval",
      title: "Inverted ISO 8601-2 EDTF date interval",
      description: "Appends an EDTF interval 2025-12-01/2020-01-01 where start > end (M2001)",
      category: "physics",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n2025-12-01/2020-01-01",
      },
    },
    {
      id: "invalid-month",
      title: "Out-of-range EDTF month 45",
      description: "Appends an EDTF date 2026-45-01 exceeding calendar/seasonal month bounds (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n2026-45-01",
      },
    },
    {
      id: "edtf-parse-error",
      title: "Malformed EDTF qualifier syntax",
      description: "Appends an invalid EDTF expression with illegal qualifier tokens (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n2026-02-30??!!@@",
      },
    },
  ],

  fountain: [
    {
      id: "malformed-scene-heading",
      title: "Malformed Fountain scene heading",
      description: "Appends an empty scene heading missing location after INT. prefix (F2001)",
      category: "semantic",
      code: "F2001",
      anchor: {
        position: "after",
        snippet: "\n\nINT. -",
      },
    },
    {
      id: "orphan-dialogue",
      title: "Orphan Fountain parenthetical without cue",
      description: "Appends a dialogue parenthetical not preceded by a character cue (F3001)",
      category: "topology",
      code: "F3001",
      anchor: {
        position: "after",
        snippet: "\n\n(whispering without character cue)",
      },
    },
    {
      id: "fountain-parse-error",
      title: "Malformed trailing whitespace line",
      description: "Appends trailing whitespace without newline triggering GLR parse error (F1001)",
      category: "syntax",
      code: "F1001",
      anchor: {
        position: "after",
        snippet: "\n\n   ",
      },
    },
  ],

  gedcom: [
    {
      id: "broken-xref",
      title: "Broken GEDCOM family cross-reference",
      description: "Inserts an INDI record pointing to nonexistent family @F999@ (G3001)",
      category: "topology",
      code: "G3001",
      anchor: {
        fallbackRegex: /^0\s+TRLR\b/m,
        position: "before",
        snippet: "0 @I99@ INDI\n1 NAME Ghost /Ancestor/\n1 FAMS @F999@\n",
      },
    },
    {
      id: "chronological-anachronism",
      title: "GEDCOM chronological birth/death anachronism",
      description: "Inserts a child born in 1900 linked to parent @I1@ born in 1920 (G4002)",
      category: "physics",
      code: "G4002",
      anchor: {
        fallbackRegex: /^0\s+TRLR\b/m,
        position: "before",
        snippet:
          "0 @I98@ INDI\n1 NAME Paradox /Pendelton/\n1 BIRT\n2 DATE 10 MAY 1900\n1 FAMC @F98@\n0 @F98@ FAM\n1 HUSB @I1@\n1 CHIL @I98@\n",
      },
    },
    {
      id: "gedcom-parse-error",
      title: "Malformed GEDCOM level/tag record",
      description: "Inserts a GEDCOM line with non-numeric level token 'BADLVL' (G1001)",
      category: "syntax",
      code: "G1001",
      anchor: {
        fallbackRegex: /^0\s+TRLR\b/m,
        position: "before",
        snippet: "BADLVL @I97@ INVALID_TAG\n",
      },
    },
  ],

  "harris-matrix": [
    {
      id: "stratigraphic-cycle",
      title: "Harris Matrix stratigraphic DAG cycle",
      description: "Adds cyclic 'above' relations SU101 -> SU102 -> SU101 violating DAG acyclicity (HM3001)",
      category: "topology",
      code: "HM3001",
      anchor: {
        position: "after",
        snippet: "\nunit SU101;\nunit SU102;\nSU101 above SU102;\nSU102 above SU101;",
      },
    },
    {
      id: "undefined-context",
      title: "Undefined Harris Matrix stratigraphic unit",
      description: "References undeclared archaeological context SU_MISSING in relation (HM2002)",
      category: "semantic",
      code: "HM2002",
      anchor: {
        position: "after",
        snippet: "\nSU101 cuts SU_MISSING;",
      },
    },
    {
      id: "harris-parse-error",
      title: "Malformed Harris Matrix unit statement",
      description: "Appends an incomplete stratigraphic statement missing relation target (HM1001)",
      category: "syntax",
      code: "HM1001",
      anchor: {
        position: "after",
        snippet: "\nunit BROKEN_SU ===",
      },
    },
  ],

  iiif: [
    {
      id: "invalid-media-fragment",
      title: "Invalid IIIF Presentation media fragment",
      description: "Injects an annotation targeting negative xywh=-10,-10,0,0 fragment selector (IIIF3001)",
      category: "physics",
      code: "IIIF3001",
      anchor: {
        fallbackRegex: /"type"\s*:\s*"AnnotationPage",\s*"items"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n          { "id": "https://example.org/iiif/manuscript-codex-1/annotation/fault-xywh", "type": "Annotation", "motivation": "commenting", "target": "https://example.org/iiif/manuscript-codex-1/canvas/f1r#xywh=-10,-10,0,0" },',
      },
    },
    {
      id: "missing-type",
      title: "Invalid IIIF Presentation 3.0 resource type",
      description: "Injects a Canvas item missing mandatory 'type' property (IIIF2003)",
      category: "semantic",
      code: "IIIF2003",
      anchor: {
        fallbackRegex: /"type"\s*:\s*"Manifest",[\s\S]*?"items"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n    { "id": "https://example.org/iiif/manuscript-codex-1/canvas/fault-bad", "width": 1200, "height": 1800, "items": [] },',
      },
    },
    {
      id: "iiif-parse-error",
      title: "Malformed IIIF JSON-LD token",
      description: "Injects an unclosed JSON array fragment into IIIF manifest (IIIF1001)",
      category: "syntax",
      code: "IIIF1001",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: ',\n  "_broken_iiif": [true,\n',
      },
    },
  ],

  lpf: [
    {
      id: "inverted-timespan",
      title: "Inverted Linked Places timespan",
      description: "Injects a Feature with timespan where start (1453) exceeds end (0330) (L3001)",
      category: "physics",
      code: "L3001",
      anchor: {
        fallbackRegex: /"features"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n    { "@id": "https://pleiades.stoa.org/places/999001", "type": "Feature", "properties": { "title": "InvertedTimespanPlace" }, "when": { "timespans": [{ "start": { "in": "1453" }, "end": { "in": "0330" } }] } },',
      },
    },
    {
      id: "coordinate-out-of-range",
      title: "Out-of-range WGS84 coordinates in LPF",
      description: "Injects a Feature GeoJSON Point with illegal longitude 250.0 and latitude -120.0 (L3002)",
      category: "type",
      code: "L3002",
      anchor: {
        fallbackRegex: /"features"\s*:\s*\[/,
        position: "after",
        snippet:
          '\n    { "@id": "https://pleiades.stoa.org/places/999002", "type": "Feature", "properties": { "title": "OutOfRangeCoordPlace" }, "geometry": { "type": "Point", "coordinates": [250.0, -120.0] } },',
      },
    },
    {
      id: "lpf-parse-error",
      title: "Malformed Linked Places JSON-LD",
      description: "Injects an unclosed JSON array fragment breaking LPF parsing (L1001)",
      category: "syntax",
      code: "L1001",
      anchor: {
        fallbackRegex: /\}\s*$/,
        position: "before",
        snippet: ',\n  "_broken_lpf": [null,\n',
      },
    },
  ],
};
