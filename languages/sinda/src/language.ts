// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSindaLibrarySync } from "./catalog/library-package-adapter.js";
import { SindaErrorCode } from "./errors.js";
import { sindaIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for NASA SINDA / SINDA-FLUINT
 * (Systems Improved Numerical Differencing Analyzer, `.sin`, `.sinda`, `.sdo`).
 */
export const sindaLanguage = language({
  name: "sinda",
  fileExtensions: [".sin", ".sinda", ".sdo"],
  maturity: "beta",
  indexing: sindaIndexing,
  lsp: {
    fileExtensions: [".sin", ".sinda", ".sdo"],
  },
  errorCodes: SindaErrorCode,

  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $["Comment"]!)],

  rules: {
    SindaDeck: ($) =>
      seq(
        repeat(
          choice(
            $["OptionsBlock"]!,
            $["NodeDataBlock"]!,
            $["ConductorDataBlock"]!,
            $["ConstantsDataBlock"]!,
            $["ArrayDataBlock"]!,
            $["SourceDataBlock"]!,
            $["ExecutionBlock"]!,
            $["Variables1Block"]!,
            $["Variables2Block"]!,
            $["OutputCallsBlock"]!,
          ),
        ),
        optional($["EndOfData"]!),
      ),

    OptionsBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "OPTIONS"),
        semanticToken("keyword", "DATA"),
        repeat($["OptionEntry"]!),
      ),

    OptionEntry: ($) =>
      choice(
        seq(
          semanticToken("keyword", "TITLE"),
          optional(semanticToken("operator", "=")),
          field("value", choice($["StringLiteral"]!, $["Identifier"]!)),
        ),
        seq(
          field("key", semanticToken("property", $["Identifier"]!)),
          semanticToken("operator", "="),
          field("value", choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!)),
        ),
      ),

    NodeDataBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "NODE"),
        semanticToken("keyword", "DATA"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["NodeRecord"]!),
      ),

    NodeRecord: ($) =>
      seq(
        field("nodeId", $["SignedInteger"]!),
        optional(","),
        field("initialTemp", $["NumberLiteral"]!),
        optional(seq(optional(","), field("capacitance", $["NumberLiteral"]!))),
      ),

    ConductorDataBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "CONDUCTOR"),
        semanticToken("keyword", "DATA"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["ConductorRecord"]!),
      ),

    ConductorRecord: ($) =>
      seq(
        field("conductorId", $["SignedInteger"]!),
        optional(","),
        field("nodeI", $["SignedInteger"]!),
        optional(","),
        field("nodeJ", $["SignedInteger"]!),
        optional(","),
        field("conductance", $["NumberLiteral"]!),
      ),

    ConstantsDataBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "CONSTANTS"),
        semanticToken("keyword", "DATA"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["ConstantAssignment"]!),
      ),

    ConstantAssignment: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", $["NumberLiteral"]!),
        optional(","),
      ),

    ArrayDataBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "ARRAY"),
        semanticToken("keyword", "DATA"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["ArrayRecord"]!),
      ),

    ArrayRecord: ($) => seq(field("arrayId", $["SignedInteger"]!), repeat(seq(optional(","), $["NumberLiteral"]!))),

    SourceDataBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "SOURCE"),
        semanticToken("keyword", "DATA"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["SourceRecord"]!),
      ),

    SourceRecord: ($) =>
      seq(field("nodeId", $["SignedInteger"]!), optional(","), field("heatLoad", $["NumberLiteral"]!)),

    ExecutionBlock: ($) =>
      seq(semanticToken("keyword", "HEADER"), semanticToken("keyword", "EXECUTION"), repeat($["ExecutionCall"]!)),

    ExecutionCall: ($) =>
      seq(
        optional(semanticToken("keyword", "CALL")),
        field("routine", semanticToken("function", $["Identifier"]!)),
        optional(seq("(", optional($["ArgList"]!), ")")),
      ),

    ArgList: ($) =>
      seq(
        choice($["Identifier"]!, $["NumberLiteral"]!),
        repeat(seq(",", choice($["Identifier"]!, $["NumberLiteral"]!))),
      ),

    Variables1Block: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "VARIABLES"),
        semanticToken("number", "1"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["VariableStatement"]!),
      ),

    Variables2Block: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "VARIABLES"),
        semanticToken("number", "2"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["VariableStatement"]!),
      ),

    VariableStatement: ($) =>
      seq(
        field("lhs", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("rhs", choice($["NumberLiteral"]!, $["Identifier"]!)),
      ),

    OutputCallsBlock: ($) =>
      seq(
        semanticToken("keyword", "HEADER"),
        semanticToken("keyword", "OUTPUT"),
        semanticToken("keyword", "CALLS"),
        optional(seq(",", field("submodel", semanticToken("namespace", $["Identifier"]!, ["declaration"])))),
        repeat($["ExecutionCall"]!),
      ),

    EndOfData: () =>
      seq(semanticToken("keyword", "END"), semanticToken("keyword", "OF"), semanticToken("keyword", "DATA")),

    SignedInteger: () => semanticToken("number", /[+-]?\d+/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'/),
    Comment: () => semanticToken("comment", /(?:\$[^\r\n]*|C[ \t][^\r\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSindaLibrarySync();
