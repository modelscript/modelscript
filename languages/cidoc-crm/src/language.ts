// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

/**
 * CIDOC-CRM (ISO 21127 v7.1.3) & LRMoo declarative assertion language definition
 * (`.crm`, `.cidoc`), compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const cidocCrmLanguage = language({
  name: "cidoc-crm",
  displayName: "CIDOC-CRM / LRMoo",
  fileExtensions: [".crm", ".cidoc"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".crm", ".cidoc"],
    folding: ["EntityBody"],
    outline: ["PrefixDecl", "EntityDecl", "TimespanDecl", "TripleDecl"],
  },

  extras: () => [/\s/, semanticToken("comment", /#.*/), semanticToken("comment", /\/\/[^\r\n]*/)],

  word: ($) => $["IDENT"]!,

  rules: {
    Document: ($) => repeat($["Statement"]!),

    Statement: ($) => choice($["PrefixDecl"]!, $["EntityDecl"]!, $["TimespanDecl"]!, $["TripleDecl"]!),

    PrefixDecl: ($) =>
      seq(
        semanticToken("keyword", "prefix"),
        semanticToken("namespace", optional(field("prefix", $["IDENT"]!)), ["declaration"]),
        ":",
        field("iri", $["IRIREF"]!),
        ";",
      ),

    EntityDecl: ($) =>
      seq(
        semanticToken("keyword", "entity"),
        semanticToken("variable", field("id", $["EntityRef"]!), ["declaration"]),
        ":",
        semanticToken("class", field("class", $["ClassRef"]!)),
        choice($["EntityBody"]!, ";"),
      ),

    EntityBody: ($) => seq("{", repeat($["EntityProperty"]!), "}"),

    EntityProperty: ($) =>
      seq(semanticToken("property", field("key", $["PropertyKey"]!)), ":", field("value", $["PropertyValue"]!), ";"),

    PropertyKey: ($) => choice($["IDENT"]!, "timespan", "prefix", "entity", "triple", "edtf"),

    PropertyValue: ($) => choice($["STRING"]!, $["IRIREF"]!, $["QNAME"]!, $["IDENT"]!, $["NUMBER"]!),

    TimespanDecl: ($) =>
      seq(
        semanticToken("keyword", "timespan"),
        semanticToken("variable", field("id", $["EntityRef"]!), ["declaration"]),
        semanticToken("keyword", "edtf"),
        field("edtf", $["STRING"]!),
        ";",
      ),

    TripleDecl: ($) =>
      seq(
        semanticToken("keyword", "triple"),
        field("subject", $["EntityRef"]!),
        semanticToken("property", field("predicate", $["PropertyRef"]!)),
        field("object", $["ObjectTerm"]!),
        ";",
      ),

    EntityRef: ($) => choice($["IRIREF"]!, $["QNAME"]!, $["IDENT"]!),

    ClassRef: ($) => choice($["IRIREF"]!, $["QNAME"]!, $["IDENT"]!),

    PropertyRef: ($) => choice($["IRIREF"]!, $["QNAME"]!, $["IDENT"]!),

    ObjectTerm: ($) => choice($["IRIREF"]!, $["QNAME"]!, $["IDENT"]!, $["STRING"]!, $["NUMBER"]!),

    IRIREF: () => semanticToken("string", /<[^<>"{}|^`\\\s]*>/),
    QNAME: () => semanticToken("type", /[a-zA-Z_][a-zA-Z0-9_-]*:[a-zA-Z0-9_.-]+|:[a-zA-Z0-9_.-]+/),
    IDENT: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_-]*/),
    STRING: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),
    NUMBER: () => semanticToken("number", /-?[0-9]+(?:\.[0-9]+)?/),
  },

  symbols: {
    Document: { name: "$self", kind: "Package", scope: true },
    PrefixDecl: { name: "prefix", kind: "Namespace", scope: false },
    EntityDecl: { name: "id", kind: "Object", scope: false },
    TimespanDecl: { name: "id", kind: "Variable", scope: false },
  },
});

export default cidocCrmLanguage;
