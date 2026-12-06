// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq, token } from "@modelscript/dsl";
import { OntolexErrorCode } from "./errors.js";

/**
 * W3C OntoLex-Lemon / TEI Lex-0 declarative lexicon DSL language definition
 * (`.ontolex`, `.lemon`), compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const ontolexLanguage = language({
  name: "ontolex",
  displayName: "OntoLex-Lemon / TEI Lex-0",
  fileExtensions: [".ontolex", ".lemon"],
  maturity: "experimental",
  errorCodes: OntolexErrorCode,
  lsp: {
    fileExtensions: [".ontolex", ".lemon"],
    folding: ["LexiconDecl", "EntryDecl", "SenseDecl", "FormBlock"],
    outline: ["PrefixDecl", "LexiconDecl", "EntryDecl", "SenseDecl", "FormDecl"],
  },

  extras: ($) => [/[ \t\r\n]+/, $.Comment],

  word: ($) => $["Identifier"]!,

  rules: {
    Document: ($) => repeat($["TopStatement"]!),

    TopStatement: ($) => choice($["PrefixDecl"]!, $["LexiconDecl"]!, $["EntryDecl"]!),

    PrefixDecl: ($) =>
      seq(
        semanticToken("keyword", "prefix"),
        semanticToken("namespace", field("prefix", $["Identifier"]!), ["declaration"]),
        ":",
        field("iri", $["IriRef"]!),
        ";",
      ),

    LexiconDecl: ($) =>
      seq(
        semanticToken("keyword", "lexicon"),
        semanticToken("namespace", field("id", $["Identifier"]!), ["declaration"]),
        "{",
        repeat($["LexiconMember"]!),
        "}",
      ),

    LexiconMember: ($) => choice($["EntryDecl"]!, $["PropertyDecl"]!),

    EntryDecl: ($) =>
      seq(
        semanticToken("keyword", "entry"),
        semanticToken("class", field("id", $["Identifier"]!), ["declaration"]),
        "{",
        repeat($["EntryMember"]!),
        "}",
      ),

    EntryMember: ($) => choice($["FormDecl"]!, $["SenseDecl"]!, $["PropertyDecl"]!),

    FormDecl: ($) =>
      seq(
        semanticToken("keyword", "form"),
        optional(semanticToken("variable", field("id", $["Identifier"]!), ["declaration"])),
        field("rep", $["LangString"]!),
        choice(";", $["FormBlock"]!),
      ),

    FormBlock: ($) => seq("{", repeat($["PropertyDecl"]!), "}"),

    SenseDecl: ($) =>
      seq(
        semanticToken("keyword", "sense"),
        semanticToken("variable", field("id", $["Identifier"]!), ["declaration"]),
        "{",
        repeat($["PropertyDecl"]!),
        "}",
      ),

    PropertyDecl: ($) =>
      seq(semanticToken("property", field("key", $["PropertyKey"]!)), ":", field("value", $["PropertyValue"]!), ";"),

    PropertyKey: ($) =>
      choice(
        $["Identifier"]!,
        "language",
        "lexicon",
        "pos",
        "canonical",
        "evokes",
        "definition",
        "reference",
        "writtenRep",
        "phoneticRep",
        "subsense",
        "synonym",
        "antonym",
        "relatedSense",
        "senseRef",
      ),

    PropertyValue: ($) => choice($["LangString"]!, $["IriRef"]!, $["QualifiedName"]!, $["Identifier"]!),

    LangString: ($) => seq(field("text", $["StringLiteral"]!), optional(field("lang", $["LangTag"]!))),

    LangTag: () => semanticToken("type", /@[A-Za-z0-9_-]+/),

    IriRef: () => semanticToken("string", /<[^<>"{}|^`\\\s]*>/),

    QualifiedName: () => semanticToken("type", /[A-Za-z_][A-Za-z0-9_-]*:[A-Za-z0-9_.-]+/),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_-]*/),

    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),

    Comment: () => semanticToken("comment", token(choice(/#[^\r\n]*/, /\/\/[^\r\n]*/))),
  },
});

export default ontolexLanguage;
