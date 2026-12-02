// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInCsmpLibrarySync } from "./catalog/library-package-adapter.js";
import { CsmpErrorCode } from "./errors.js";
import { csmpIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * IBM System/360 CSMP (Continuous System Modeling Program, 1967) and SCi CSSL-67.
 */
export const csmpLanguage = language({
  name: "csmp",
  fileExtensions: [".csmp", ".cssl", ".csm"],
  maturity: "beta",
  indexing: csmpIndexing,
  lsp: {
    fileExtensions: [".csmp", ".cssl", ".csm"],
  },
  errorCodes: CsmpErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["TitleStmt"]!,
          $["SectionHeader"]!,
          $["SortDirective"]!,
          $["ParamDecl"]!,
          $["ConstDecl"]!,
          $["InconDecl"]!,
          $["FixedDecl"]!,
          $["FunctionDecl"]!,
          $["MacroBlock"]!,
          $["ProcedureBlock"]!,
          $["TimerStmt"]!,
          $["MethodStmt"]!,
          $["PrintStmt"]!,
          $["PrtpltStmt"]!,
          $["ControlKeyword"]!,
          $["AssignmentStmt"]!,
          $["Comment"]!,
        ),
      ),

    TitleStmt: () => seq(semanticToken("keyword", "TITLE"), semanticToken("string", /[^\r\n]*/)),

    SectionHeader: () => semanticToken("keyword", choice("INITIAL", "DYNAMIC", "TERMINAL")),

    SortDirective: () => semanticToken("macro", choice("SORT", "NOSORT")),

    ParamDecl: ($) =>
      seq(semanticToken("keyword", choice("PARAM", "PARAMETER")), $["DataItem"]!, repeat(seq(",", $["DataItem"]!))),

    ConstDecl: ($) =>
      seq(semanticToken("keyword", choice("CONST", "CONSTANT")), $["DataItem"]!, repeat(seq(",", $["DataItem"]!))),

    InconDecl: ($) => seq(semanticToken("keyword", "INCON"), $["DataItem"]!, repeat(seq(",", $["DataItem"]!))),

    DataItem: ($) =>
      seq(
        field("name", semanticToken("parameter", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("value", choice($["NumberLiteral"]!, $["ValueList"]!)),
      ),

    ValueList: ($) => seq("(", $["NumberLiteral"]!, repeat(seq(",", $["NumberLiteral"]!)), ")"),

    FixedDecl: ($) =>
      seq(
        semanticToken("type", "FIXED"),
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
      ),

    FunctionDecl: ($) =>
      seq(
        semanticToken("keyword", "FUNCTION"),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        $["PointPair"]!,
        repeat(seq(",", $["PointPair"]!)),
      ),

    PointPair: ($) =>
      choice(
        seq("(", $["NumberLiteral"]!, ",", $["NumberLiteral"]!, ")"),
        seq($["NumberLiteral"]!, ",", $["NumberLiteral"]!),
      ),

    MacroBlock: ($) =>
      seq(
        semanticToken("keyword", "MACRO"),
        $["IdentifierList"]!,
        semanticToken("operator", "="),
        field("name", semanticToken("macro", $["Identifier"]!, ["declaration"])),
        "(",
        optional($["IdentifierList"]!),
        ")",
        repeat(choice($["AssignmentStmt"]!, $["Comment"]!)),
        semanticToken("keyword", choice("ENDMAC", "ENDMACRO")),
      ),

    ProcedureBlock: ($) =>
      seq(
        semanticToken("keyword", "PROCEDURE"),
        $["IdentifierList"]!,
        semanticToken("operator", "="),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        "(",
        optional($["IdentifierList"]!),
        ")",
        repeat(choice($["AssignmentStmt"]!, $["Comment"]!)),
        semanticToken("keyword", choice("ENDPRO", "ENDPROCEDURE")),
      ),

    IdentifierList: ($) => seq($["Identifier"]!, repeat(seq(",", $["Identifier"]!))),

    TimerStmt: ($) => seq(semanticToken("keyword", "TIMER"), $["DataItem"]!, repeat(seq(",", $["DataItem"]!))),

    MethodStmt: ($) =>
      seq(semanticToken("keyword", "METHOD"), field("method", semanticToken("enumMember", $["Identifier"]!))),

    PrintStmt: ($) => seq(semanticToken("keyword", "PRINT"), $["Identifier"]!, repeat(seq(",", $["Identifier"]!))),

    PrtpltStmt: ($) =>
      seq(
        semanticToken("keyword", "PRTPLT"),
        $["Identifier"]!,
        optional(seq("(", $["IdentifierList"]!, ")")),
        repeat(seq(",", $["Identifier"]!)),
      ),

    ControlKeyword: () => semanticToken("keyword", choice("END", "STOP", "ENDJOB", "CONTINUE", "RESET")),

    AssignmentStmt: ($) =>
      seq(
        field("target", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("expr", $["Expr"]!),
      ),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        seq(semanticToken("operator", choice("+", "-")), $["Factor"]!),
        seq($["Primary"]!, optional(seq(semanticToken("operator", choice("**", "^")), $["Factor"]!))),
      ),

    Primary: ($) => choice($["CallExpr"]!, $["NumberLiteral"]!, $["Identifier"]!, seq("(", $["Expr"]!, ")")),

    CallExpr: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
        ")",
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /(?:\*[^\r\n]*|\/\/[^\r\n]*|![^\r\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInCsmpLibrarySync();
