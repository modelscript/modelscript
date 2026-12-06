// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { LispErrorCode } from "./errors.js";
import { lispIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * LISP 1.5 (John McCarthy, 1958) and Macsyma (MIT Project MAC, 1968).
 */
export const lispLanguage = language({
  name: "lisp",
  fileExtensions: [".lsp", ".lisp", ".mac", ".max"],
  maturity: "experimental",
  indexing: lispIndexing,
  lsp: {
    fileExtensions: [".lsp", ".lisp", ".mac", ".max"],
  },
  errorCodes: LispErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["SForm"]!, $["QuotedForm"]!, $["MacsymaTopItem"]!, $["Comment"]!)),

    SForm: ($) =>
      choice($["DefunForm"]!, $["SetqForm"]!, $["LambdaForm"]!, $["CondForm"]!, $["LetForm"]!, $["ListForm"]!),

    DefunForm: ($) =>
      prec(
        2,
        seq(
          "(",
          semanticToken("keyword", choice("DEFUN", "defun")),
          field("name", semanticToken("function", $["Symbol"]!, ["declaration"])),
          "(",
          repeat($["Symbol"]!),
          ")",
          repeat($["SExpr"]!),
          ")",
        ),
      ),

    SetqForm: ($) =>
      prec(
        2,
        seq(
          "(",
          semanticToken("keyword", choice("SETQ", "setq")),
          repeat(seq(field("target", semanticToken("variable", $["Symbol"]!, ["declaration"])), $["SExpr"]!)),
          ")",
        ),
      ),

    LambdaForm: ($) =>
      prec(
        2,
        seq(
          "(",
          semanticToken("keyword", choice("LAMBDA", "lambda")),
          "(",
          repeat($["Symbol"]!),
          ")",
          repeat($["SExpr"]!),
          ")",
        ),
      ),

    CondForm: ($) => prec(2, seq("(", semanticToken("keyword", choice("COND", "cond")), repeat($["CondClause"]!), ")")),

    CondClause: ($) => seq("(", $["SExpr"]!, repeat($["SExpr"]!), ")"),

    LetForm: ($) =>
      prec(
        2,
        seq(
          "(",
          semanticToken("keyword", choice("LET", "let")),
          "(",
          repeat($["LetBinding"]!),
          ")",
          repeat($["SExpr"]!),
          ")",
        ),
      ),

    LetBinding: ($) =>
      seq("(", field("name", semanticToken("variable", $["Symbol"]!, ["declaration"])), $["SExpr"]!, ")"),

    ListForm: ($) => seq("(", repeat($["SExpr"]!), ")"),

    QuotedForm: ($) =>
      seq(
        semanticToken("operator", "'"),
        choice($["SForm"]!, $["DiffExpr"]!, $["IntegrateExpr"]!, $["Symbol"]!, $["NumberLiteral"]!),
      ),

    SExpr: ($) =>
      choice(
        $["SForm"]!,
        $["QuotedForm"]!,
        $["SExprOperator"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["Symbol"]!,
      ),

    SExprOperator: () =>
      semanticToken("operator", choice("+", "-", "*", "/", "^", "**", "=", "<", "<=", ">", ">=", "/=", "!=")),

    MacsymaTopItem: ($) =>
      choice(
        seq(
          $["Symbol"]!,
          semanticToken("operator", choice(":", ":=", "=")),
          field("expr", $["MacsymaExpr"]!),
          optional("$"),
        ),
        prec(2, seq($["Symbol"]!, "(", optional($["ArgList"]!), ")", optional("$"))),
        seq($["Symbol"]!, "$"),
        prec(1, $["Symbol"]!),
      ),

    ArgList: ($) => seq($["MacsymaExpr"]!, repeat(seq(",", $["MacsymaExpr"]!))),

    MacsymaExpr: ($) => seq($["MacsymaRelExpr"]!, optional(seq(semanticToken("operator", "="), $["MacsymaRelExpr"]!))),

    MacsymaRelExpr: ($) =>
      seq(
        $["MacsymaAddExpr"]!,
        repeat(seq(semanticToken("operator", choice("<", "<=", ">", ">=", "#", "!=")), $["MacsymaAddExpr"]!)),
      ),

    MacsymaAddExpr: ($) =>
      seq($["MacsymaMulExpr"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["MacsymaMulExpr"]!))),

    MacsymaMulExpr: ($) =>
      seq($["MacsymaPowExpr"]!, repeat(seq(semanticToken("operator", choice("*", "/")), $["MacsymaPowExpr"]!))),

    MacsymaPowExpr: ($) =>
      seq($["MacsymaUnaryExpr"]!, optional(seq(semanticToken("operator", choice("^", "**")), $["MacsymaPowExpr"]!))),

    MacsymaUnaryExpr: ($) =>
      choice(seq(semanticToken("operator", choice("+", "-", "'")), $["MacsymaUnaryExpr"]!), $["MacsymaPrimary"]!),

    MacsymaPrimary: ($) =>
      choice(
        $["DiffExpr"]!,
        $["IntegrateExpr"]!,
        $["SolveExpr"]!,
        $["MacsymaCallOrSymbol"]!,
        $["MacsymaList"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        seq("(", $["MacsymaExpr"]!, ")"),
      ),

    DiffExpr: ($) => prec(2, seq(semanticToken("function", "diff"), "(", $["ArgList"]!, ")")),

    IntegrateExpr: ($) => prec(2, seq(semanticToken("function", "integrate"), "(", $["ArgList"]!, ")")),

    SolveExpr: ($) => prec(2, seq(semanticToken("function", "solve"), "(", $["ArgList"]!, ")")),

    MacsymaCallOrSymbol: ($) =>
      choice(prec(2, seq($["Symbol"]!, "(", optional($["ArgList"]!), ")")), prec(1, $["Symbol"]!)),

    MacsymaList: ($) => seq("[", optional($["ArgList"]!), "]"),

    Symbol: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z_][A-Za-z0-9_]*)*/),
    NumberLiteral: () => semanticToken("number", /-?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),
    Comment: () => semanticToken("comment", /;[^\r\n]*|\/\*([^*]|\*+[^*/])*\*+\//),
  },
});

export default lispLanguage;
