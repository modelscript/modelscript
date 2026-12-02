// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInAsn1LibrarySync } from "./catalog/library-package-adapter.js";
import { Asn1ErrorCode } from "./errors.js";
import { asn1Indexing } from "./indexing.js";

/**
 * DSL language specification for ISO/ITU-T X.208 / X.680 ASN.1 (.asn, .asn1, .mib).
 */
export const asn1Language = language({
  name: "asn1",
  fileExtensions: [".asn", ".asn1", ".mib"],
  maturity: "beta",
  indexing: asn1Indexing,
  lsp: {
    fileExtensions: [".asn", ".asn1", ".mib"],
  },
  ui: {
    panels: [
      {
        id: "asn1Editor",
        viewType: "modelscript.asn1Editor",
        title: "ASN.1 Schema & BER/DER TLV Inspector",
        shortTitle: "ASN.1",
        selector: ["*.asn", "*.asn1", "*.mib"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/Asn1Panel.tsx",
        artifactViewTypes: ["asn1", "asn"],
      },
    ],
  },

  errorCodes: Asn1ErrorCode,

  extras: () => [/\s+/],

  rules: {
    ModuleDefinition: ($) =>
      seq(
        repeat($["Comment"]!),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        optional($["OidValue"]!),
        semanticToken("keyword", "DEFINITIONS"),
        optional($["TagDefault"]!),
        optional(seq(semanticToken("keyword", "EXTENSIBILITY"), semanticToken("keyword", "IMPLIED"))),
        semanticToken("operator", "::="),
        semanticToken("keyword", "BEGIN"),
        optional($["ExportsClause"]!),
        optional($["ImportsClause"]!),
        repeat(choice($["TypeAssignment"]!, $["ValueAssignment"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
        repeat($["Comment"]!),
      ),

    TagDefault: () =>
      choice(
        seq(semanticToken("keyword", "AUTOMATIC"), semanticToken("keyword", "TAGS")),
        seq(semanticToken("keyword", "EXPLICIT"), semanticToken("keyword", "TAGS")),
        seq(semanticToken("keyword", "IMPLICIT"), semanticToken("keyword", "TAGS")),
      ),

    ExportsClause: ($) =>
      seq(
        semanticToken("keyword", "EXPORTS"),
        choice(semanticToken("keyword", "ALL"), seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!)))),
        ";",
      ),

    ImportsClause: ($) => seq(semanticToken("keyword", "IMPORTS"), repeat($["SymbolsFromModule"]!), ";"),

    SymbolsFromModule: ($) =>
      seq(
        $["Identifier"]!,
        repeat(seq(",", $["Identifier"]!)),
        semanticToken("keyword", "FROM"),
        field("fromModule", semanticToken("namespace", $["Identifier"]!)),
        optional($["OidValue"]!),
      ),

    TypeAssignment: ($) =>
      seq(
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "::="),
        field("type", $["TypeExpr"]!),
      ),

    ValueAssignment: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        field("type", $["TypeExpr"]!),
        semanticToken("operator", "::="),
        field("value", choice($["OidValue"]!, $["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!)),
      ),

    TypeExpr: ($) =>
      choice(
        $["TaggedType"]!,
        $["SequenceOfType"]!,
        $["SetOfType"]!,
        $["SequenceType"]!,
        $["SetType"]!,
        $["ChoiceType"]!,
        $["EnumeratedType"]!,
        $["PrimitiveType"]!,
        $["TypeReference"]!,
      ),

    TaggedType: ($) =>
      seq($["Tag"]!, optional(semanticToken("keyword", choice("EXPLICIT", "IMPLICIT"))), $["TypeExpr"]!),

    Tag: ($) =>
      seq(
        "[",
        optional(semanticToken("keyword", choice("UNIVERSAL", "APPLICATION", "PRIVATE"))),
        field("tagNumber", $["NumberLiteral"]!),
        "]",
      ),

    SequenceType: ($) => seq(semanticToken("keyword", "SEQUENCE"), "{", optional($["ComponentList"]!), "}"),

    SetType: ($) => seq(semanticToken("keyword", "SET"), "{", optional($["ComponentList"]!), "}"),

    ChoiceType: ($) => seq(semanticToken("keyword", "CHOICE"), "{", optional($["ComponentList"]!), "}"),

    SequenceOfType: ($) =>
      seq(
        semanticToken("keyword", "SEQUENCE"),
        optional($["Constraint"]!),
        semanticToken("keyword", "OF"),
        $["TypeExpr"]!,
      ),

    SetOfType: ($) =>
      seq(semanticToken("keyword", "SET"), optional($["Constraint"]!), semanticToken("keyword", "OF"), $["TypeExpr"]!),

    ComponentList: ($) => seq($["ComponentItem"]!, repeat(seq(",", $["ComponentItem"]!))),

    ComponentItem: ($) =>
      choice(
        semanticToken("operator", "..."),
        seq(
          field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
          field("type", $["TypeExpr"]!),
          optional(
            choice(
              semanticToken("keyword", "OPTIONAL"),
              seq(
                semanticToken("keyword", "DEFAULT"),
                choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!, $["OidValue"]!),
              ),
            ),
          ),
        ),
      ),

    EnumeratedType: ($) => seq(semanticToken("keyword", "ENUMERATED"), "{", optional($["NamedNumberList"]!), "}"),

    NamedNumberList: ($) => seq($["NamedNumberItem"]!, repeat(seq(",", $["NamedNumberItem"]!))),

    NamedNumberItem: ($) =>
      choice(
        semanticToken("operator", "..."),
        seq(
          field("name", semanticToken("enumMember", $["Identifier"]!, ["declaration"])),
          optional(seq("(", $["NumberLiteral"]!, ")")),
        ),
      ),

    PrimitiveType: ($) =>
      seq(
        choice(
          semanticToken("type", "BOOLEAN"),
          semanticToken("type", "REAL"),
          semanticToken("type", "NULL"),
          seq(semanticToken("type", "OCTET"), semanticToken("type", "STRING")),
          seq(semanticToken("type", "OBJECT"), semanticToken("type", "IDENTIFIER")),
          semanticToken("type", "UTF8String"),
          semanticToken("type", "IA5String"),
          semanticToken("type", "PrintableString"),
          semanticToken("type", "VisibleString"),
          semanticToken("type", "NumericString"),
          semanticToken("type", "UTCTime"),
          semanticToken("type", "GeneralizedTime"),
          seq(semanticToken("type", "INTEGER"), optional(seq("{", optional($["NamedNumberList"]!), "}"))),
          seq(
            semanticToken("type", "BIT"),
            semanticToken("type", "STRING"),
            optional(seq("{", optional($["NamedNumberList"]!), "}")),
          ),
        ),
        optional($["Constraint"]!),
      ),

    TypeReference: ($) => seq(field("ref", semanticToken("type", $["Identifier"]!)), optional($["Constraint"]!)),

    Constraint: ($) =>
      seq("(", choice(seq(semanticToken("keyword", "SIZE"), "(", $["BoundExpr"]!, ")"), $["BoundExpr"]!), ")"),

    BoundExpr: ($) =>
      seq(
        choice(semanticToken("keyword", "MIN"), $["NumberLiteral"]!),
        optional(seq(semanticToken("operator", ".."), choice(semanticToken("keyword", "MAX"), $["NumberLiteral"]!))),
      ),

    OidValue: ($) =>
      seq(
        "{",
        repeat(
          choice(
            seq(semanticToken("enumMember", $["Identifier"]!), "(", $["NumberLiteral"]!, ")"),
            $["NumberLiteral"]!,
            semanticToken("enumMember", $["Identifier"]!),
          ),
        ),
        "}",
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_-]*/),
    NumberLiteral: () => semanticToken("number", /-?\d+(?:\.\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"]*"|'[^']*'[BH]?/),
    Comment: () => semanticToken("comment", /(?:--[^\n]*|\/\*([^*]|\*+[^*/])*\*+\/)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInAsn1LibrarySync();
