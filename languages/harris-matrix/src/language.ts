// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, repeat, semanticToken, seq } from "@modelscript/dsl";

/**
 * Archaeological Harris Matrix stratigraphic DSL language definition (`.hm`, `.harris`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const harrisMatrixLanguage = language({
  name: "harris-matrix",
  displayName: "Harris Matrix",
  fileExtensions: [".hm", ".harris"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".hm", ".harris"],
    folding: ["MatrixDecl", "UnitDecl"],
    outline: ["MatrixDecl", "UnitDecl"],
  },

  extras: () => [
    /\s/,
    semanticToken("comment", /\/\/[^\r\n]*/),
    semanticToken("comment", /#[^\r\n]*/),
    semanticToken("comment", /\/\*([^*]|\*[^/])*\*\//),
  ],

  word: ($) => $["IDENT"]!,

  rules: {
    Document: ($) => repeat($["MatrixDecl"]!),

    MatrixDecl: ($) =>
      seq(
        semanticToken("keyword", "matrix"),
        semanticToken("class", field("name", choice($["ContextId"]!, $["STRING"]!)), ["declaration"]),
        "{",
        repeat($["UnitDecl"]!),
        "}",
      ),

    UnitDecl: ($) =>
      seq(
        semanticToken("keyword", "unit"),
        semanticToken("variable", field("id", $["ContextId"]!), ["declaration"]),
        "{",
        repeat($["UnitProperty"]!),
        "}",
      ),

    UnitProperty: ($) =>
      choice(
        $["TypeProperty"]!,
        $["PeriodProperty"]!,
        $["EdtfProperty"]!,
        $["AboveProperty"]!,
        $["BelowProperty"]!,
        $["CutsProperty"]!,
        $["EqualProperty"]!,
      ),

    TypeProperty: ($) => seq(semanticToken("property", "type"), ":", field("value", $["UnitType"]!), ";"),

    UnitType: () => semanticToken("type", choice("deposit", "cut", "fill", "structure", "interface")),

    PeriodProperty: ($) => seq(semanticToken("property", "period"), ":", field("value", $["STRING"]!), ";"),

    EdtfProperty: ($) => seq(semanticToken("property", "edtf"), ":", field("value", $["STRING"]!), ";"),

    AboveProperty: ($) => seq(semanticToken("property", "above"), ":", field("targets", $["ContextIdList"]!), ";"),

    BelowProperty: ($) => seq(semanticToken("property", "below"), ":", field("targets", $["ContextIdList"]!), ";"),

    CutsProperty: ($) => seq(semanticToken("property", "cuts"), ":", field("targets", $["ContextIdList"]!), ";"),

    EqualProperty: ($) => seq(semanticToken("property", "equal"), ":", field("targets", $["ContextIdList"]!), ";"),

    ContextIdList: ($) => seq($["ContextId"]!, repeat(seq(",", $["ContextId"]!))),

    ContextId: ($) => choice($["IDENT"]!, $["INTEGER"]!),

    STRING: () => semanticToken("string", /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/),
    INTEGER: () => semanticToken("number", /[0-9]+/),
    IDENT: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.-]*/),
  },

  symbols: {
    MatrixDecl: { name: "name", kind: "Class", scope: true },
    UnitDecl: { name: "id", kind: "Variable", scope: false },
  },
});

export default harrisMatrixLanguage;
