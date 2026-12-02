// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSlamLibrarySync } from "./catalog/library-package-adapter.js";
import { SlamErrorCode } from "./errors.js";
import { slamIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` language specification for SLAM II
 * (Simulation Language for Alternative Modeling, Pritsker & Pegden 1979).
 */
export const slamLanguage = language({
  name: "slam",
  fileExtensions: [".slam", ".slm"],
  maturity: "beta",
  indexing: slamIndexing,
  lsp: {
    fileExtensions: [".slam", ".slm"],
  },
  errorCodes: SlamErrorCode,

  conflicts: ($) => [[$["_OptArgValue"]!, $["Identifier"]!, $["StateRef"]!]],

  extras: () => [/\s+/],

  rules: {
    Model: ($) =>
      repeat(
        choice(
          $["GenStatement"]!,
          $["LimitsStatement"]!,
          $["ContinuousStatement"]!,
          $["IntlcStatement"]!,
          $["InitializeStatement"]!,
          $["NetworkStatement"]!,
          $["EndNetworkStatement"]!,
          $["FinStatement"]!,
          $["StateEquation"]!,
          $["NetworkNode"]!,
          $["Comment"]!,
        ),
      ),

    GenStatement: ($) =>
      seq(
        semanticToken("keyword", "GEN"),
        ",",
        field("analyst", $["ArgToken"]!),
        optional(
          seq(
            ",",
            field("project", $["ArgToken"]!),
            optional(seq(",", $["ArgToken"]!, optional(seq(",", $["NumberLiteral"]!)))),
          ),
        ),
        optional(";"),
      ),

    LimitsStatement: ($) =>
      seq(
        semanticToken("keyword", "LIMITS"),
        ",",
        field("mfil", $["NumberLiteral"]!),
        optional(
          seq(",", field("matr", $["NumberLiteral"]!), optional(seq(",", field("mnentries", $["NumberLiteral"]!)))),
        ),
        optional(";"),
      ),

    ContinuousStatement: ($) =>
      seq(
        semanticToken("keyword", "CONTINUOUS"),
        ",",
        field("nneqd", $["NumberLiteral"]!),
        optional(seq(",", field("nneqs", $["NumberLiteral"]!), repeat(seq(",", $["_OptArgValue"]!)))),
        optional(";"),
      ),

    _OptArgValue: ($) => optional($["ArgValue"]!),

    IntlcStatement: ($) =>
      seq(semanticToken("keyword", "INTLC"), ",", $["Assignment"]!, repeat(seq(",", $["Assignment"]!)), optional(";")),

    InitializeStatement: ($) =>
      seq(
        semanticToken("keyword", "INITIALIZE"),
        ",",
        field("ttbeg", $["NumberLiteral"]!),
        optional(seq(",", field("ttfin", $["NumberLiteral"]!))),
        optional(";"),
      ),

    NetworkStatement: () => seq(semanticToken("keyword", "NETWORK"), optional(";")),
    EndNetworkStatement: () => seq(semanticToken("keyword", "ENDNETWORK"), optional(";")),
    FinStatement: () => seq(semanticToken("keyword", "FIN"), optional(";")),

    StateEquation: ($) =>
      seq(field("lhs", $["StateRef"]!), semanticToken("operator", "="), field("rhs", $["Expr"]!), optional(";")),

    NetworkNode: ($) =>
      seq(
        optional(seq(field("label", semanticToken("class", $["Identifier"]!, ["declaration"])), optional(":"))),
        choice(
          $["CreateNode"]!,
          $["QueueNode"]!,
          $["ActivityNode"]!,
          $["AssignNode"]!,
          $["AwaitNode"]!,
          $["FreeNode"]!,
          $["ResourceNode"]!,
          $["GateNode"]!,
          $["OpenNode"]!,
          $["CloseNode"]!,
          $["ColctNode"]!,
          $["DetectNode"]!,
          $["TerminateNode"]!,
        ),
        optional(";"),
      ),

    CreateNode: ($) => seq(semanticToken("keyword", "CREATE"), repeat(seq(",", $["_OptArgValue"]!))),
    QueueNode: ($) =>
      seq(
        semanticToken("keyword", "QUEUE"),
        optional(seq("(", $["NumberLiteral"]!, ")")),
        repeat(seq(",", $["_OptArgValue"]!)),
      ),
    ActivityNode: ($) =>
      seq(
        semanticToken("keyword", choice("ACTIVITY", "ACT")),
        optional(seq(semanticToken("operator", "/"), $["NumberLiteral"]!)),
        repeat(seq(",", $["_OptArgValue"]!)),
      ),
    AssignNode: ($) =>
      seq(semanticToken("keyword", "ASSIGN"), repeat(seq(",", choice($["Assignment"]!, $["NumberLiteral"]!)))),
    AwaitNode: ($) =>
      seq(
        semanticToken("keyword", "AWAIT"),
        optional(seq("(", $["NumberLiteral"]!, ")")),
        repeat(seq(",", $["_OptArgValue"]!)),
      ),
    FreeNode: ($) => seq(semanticToken("keyword", "FREE"), repeat(seq(",", $["_OptArgValue"]!))),
    ResourceNode: ($) =>
      seq(
        semanticToken("keyword", "RESOURCE"),
        optional(seq(semanticToken("operator", "/"), $["Identifier"]!, optional(seq("(", $["NumberLiteral"]!, ")")))),
        repeat(seq(",", $["_OptArgValue"]!)),
      ),
    GateNode: ($) =>
      seq(
        semanticToken("keyword", "GATE"),
        optional(seq(semanticToken("operator", "/"), $["Identifier"]!)),
        repeat(seq(",", $["_OptArgValue"]!)),
      ),
    OpenNode: ($) => seq(semanticToken("keyword", "OPEN"), repeat(seq(",", $["_OptArgValue"]!))),
    CloseNode: ($) => seq(semanticToken("keyword", "CLOSE"), repeat(seq(",", $["_OptArgValue"]!))),
    ColctNode: ($) => seq(semanticToken("keyword", "COLCT"), repeat(seq(",", $["_OptArgValue"]!))),
    DetectNode: ($) => seq(semanticToken("keyword", "DETECT"), repeat(seq(",", $["_OptArgValue"]!))),
    TerminateNode: ($) =>
      seq(semanticToken("keyword", choice("TERMINATE", "TERM")), optional(seq(",", $["NumberLiteral"]!))),

    Assignment: ($) =>
      seq(
        field("target", choice($["StateRef"]!, $["Identifier"]!)),
        semanticToken("operator", "="),
        field("value", $["Expr"]!),
      ),

    StateRef: ($) => seq(semanticToken("type", choice("DD", "SS", "XX", "ATRIB")), "(", $["NumberLiteral"]!, ")"),

    ArgValue: ($) => choice($["Expr"]!, $["StringLiteral"]!),

    ArgToken: ($) => choice($["StringLiteral"]!, $["DateLiteral"]!, $["Identifier"]!, $["NumberLiteral"]!),

    Expr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),
    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["Factor"]!))),
    Factor: ($) =>
      choice(
        $["StateRef"]!,
        $["FunctionCall"]!,
        $["NumberLiteral"]!,
        $["Identifier"]!,
        seq(semanticToken("operator", "-"), $["Factor"]!),
        seq("(", $["Expr"]!, ")"),
      ),

    FunctionCall: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["Expr"]!, repeat(seq(",", $["Expr"]!)))),
        ")",
      ),

    DateLiteral: () => semanticToken("number", /\d{1,2}\/\d{1,2}\/\d{2,4}/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    Comment: () => semanticToken("comment", /;[^\r\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSlamLibrarySync();
