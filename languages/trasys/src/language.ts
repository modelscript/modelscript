// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInTrasysLibrarySync } from "./catalog/library-package-adapter.js";
import { TrasysErrorCode } from "./errors.js";
import { trasysIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for NASA TRASYS (.tra, .trs, .trasys, .inp).
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm`) via `build-language-parser.js`.
 */
export const trasysLanguage = language({
  name: "trasys",
  fileExtensions: [".tra", ".trs", ".trasys", ".inp"],
  maturity: "beta",
  indexing: trasysIndexing,
  lsp: {
    fileExtensions: [".tra", ".trs", ".trasys", ".inp"],
  },
  errorCodes: TrasysErrorCode,

  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $["Comment"]!)],

  conflicts: ($) => [
    [$["SurfaceSection"]!, $["SurfaceDeclaration"]!, $["SurfaceAttribute"]!, $["VertexTuple"]!, $["Identifier"]!],
  ],

  rules: {
    Deck: ($) =>
      seq(
        repeat(choice($["OptionsSection"]!, $["SurfaceSection"]!, $["OrbitSection"]!, $["OperationsSection"]!)),
        optional($["EndOfData"]!),
      ),

    OptionsSection: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "OPTIONS"),
        semanticToken("keyword", "DATA"),
        repeat($["OptionAssignment"]!),
      ),

    OptionAssignment: ($) =>
      seq(
        field("key", semanticToken("property", $["Identifier"]!)),
        optional(semanticToken("operator", "=")),
        field("value", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!)),
      ),

    SurfaceSection: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "SURFACE"),
        semanticToken("keyword", "DATA"),
        repeat(choice($["SurfaceDeclaration"]!, $["SurfaceAttribute"]!)),
      ),

    SurfaceDeclaration: ($) =>
      seq(
        optional(semanticToken("keyword", "S")),
        field("id", semanticToken("class", $["Identifier"]!, ["declaration"])),
        field("kind", $["SurfaceKind"]!),
        repeat($["SurfaceAttribute"]!),
      ),

    SurfaceKind: () =>
      semanticToken("type", choice("RECTANGLE", "DISK", "CYLINDER", "CONE", "SPHERE", "PARABOLOID", "POLYGON")),

    SurfaceAttribute: ($) =>
      choice(
        seq(semanticToken("property", "NODE"), semanticToken("operator", "="), field("nodeId", $["NumberLiteral"]!)),
        seq(
          semanticToken("property", "PROP"),
          semanticToken("operator", "="),
          choice(
            seq(field("alpha", $["NumberLiteral"]!), ",", field("epsilon", $["NumberLiteral"]!)),
            field("coating", $["Identifier"]!),
          ),
        ),
        seq(
          semanticToken("property", "ACTIVE"),
          semanticToken("operator", "="),
          field("side", semanticToken("enumMember", choice("TOP", "BOTTOM", "BOTH", "NONE"))),
        ),
        seq(
          semanticToken("property", "SHADE"),
          semanticToken("operator", "="),
          field("shade", semanticToken("enumMember", choice("YES", "NO", "TRUE", "FALSE", "ON", "OFF"))),
        ),
        seq(
          field("transformKey", semanticToken("property", choice("TX", "TY", "TZ", "ROTX", "ROTY", "ROTZ"))),
          semanticToken("operator", "="),
          field("transformVal", $["NumberLiteral"]!),
        ),
        $["VertexTuple"]!,
        seq(
          field("attrKey", semanticToken("property", $["Identifier"]!)),
          semanticToken("operator", "="),
          field("attrVal", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!)),
        ),
      ),

    VertexTuple: ($) =>
      seq(
        "(",
        field("x", $["NumberLiteral"]!),
        ",",
        field("y", $["NumberLiteral"]!),
        ",",
        field("z", $["NumberLiteral"]!),
        ")",
      ),

    OrbitSection: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "ORBIT"),
        semanticToken("keyword", "DATA"),
        repeat($["OrbitParameter"]!),
      ),

    OrbitParameter: ($) =>
      choice(
        seq(semanticToken("property", "PLANET"), semanticToken("operator", "="), field("planet", $["Identifier"]!)),
        seq(
          field("orbitKey", semanticToken("property", choice("ALTITUDE", "BETA", "SOLAR", "ALBEDO", "PLANETIR"))),
          semanticToken("operator", "="),
          field("orbitVal", $["NumberLiteral"]!),
        ),
      ),

    OperationsSection: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "OPERATIONS"),
        semanticToken("keyword", "DATA"),
        repeat($["OperationCall"]!),
      ),

    OperationCall: ($) =>
      seq(
        optional(semanticToken("keyword", "CALL")),
        field("op", semanticToken("function", choice("FFCAL", "RKCAL", "QCAL"))),
        optional(
          seq(
            "(",
            repeat(
              seq(
                semanticToken("parameter", $["Identifier"]!),
                semanticToken("operator", "="),
                choice($["NumberLiteral"]!, $["Identifier"]!),
                optional(","),
              ),
            ),
            ")",
          ),
        ),
      ),

    EndOfData: () =>
      seq(semanticToken("keyword", "END"), semanticToken("keyword", "OF"), semanticToken("keyword", "DATA")),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:\$[^\n]*|^[Cc](?:[\s*!/-][^\n]*)?)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInTrasysLibrarySync();
