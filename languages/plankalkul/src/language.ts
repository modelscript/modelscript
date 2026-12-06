// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { PlankalkulErrorCode } from "./errors.js";
import { plankalkulIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for Konrad Zuse's
 * Plankalkul (1942-1945) in linearized notation.
 */
export const plankalkulLanguage = language({
  name: "plankalkul",
  fileExtensions: [".pk", ".plk", ".plankalkul"],
  maturity: "experimental",
  indexing: plankalkulIndexing,
  lsp: {
    fileExtensions: [".pk", ".plk", ".plankalkul"],
  },
  errorCodes: PlankalkulErrorCode,

  conflicts: ($) => [[$["LoopStmt"]!], [$["LoopStmt"]!, $["BlockStmt"]!], [$["TargetRef"]!], [$["TypedVar"]!]],

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["PlanDecl"]!, $["Statement"]!, $["Comment"]!, ";")),

    PlanDecl: ($) =>
      seq($["PlanHeader"]!, repeat(choice($["Statement"]!, $["Comment"]!, ";")), semanticToken("keyword", "Fin")),

    PlanHeader: ($) =>
      seq(
        field("planId", semanticToken("keyword", $["PlanId"]!)),
        optional(field("name", semanticToken("function", $["Identifier"]!, ["declaration"]))),
        "(",
        optional($["ParamList"]!),
        ")",
        optional(seq(semanticToken("operator", "=>"), $["ResultList"]!)),
      ),

    ParamList: ($) => seq($["TypedVar"]!, repeat(seq(",", $["TypedVar"]!))),

    ResultList: ($) => choice(seq("(", $["TypedVar"]!, repeat(seq(",", $["TypedVar"]!)), ")"), $["TypedVar"]!),

    TypedVar: ($) =>
      choice(
        seq(field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])), "[", ":", $["TypeSpec"]!, "]"),
        seq(field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])), ":", $["TypeSpec"]!),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
      ),

    TypeSpec: ($) =>
      prec.right(1, seq(semanticToken("type", $["Identifier"]!), optional(seq(".", $["NumberLiteral"]!)))),

    Statement: ($) => choice($["LoopStmt"]!, $["BlockStmt"]!, $["GuardedStmt"]!, $["AssignStmt"]!),

    LoopStmt: ($) =>
      choice(
        seq($["LoopOp"]!, "(", field("count", $["Expr"]!), ")", $["BlockStmt"]!),
        seq($["LoopOp"]!, "(", field("count", $["Expr"]!), ")"),
        seq($["LoopOp"]!, $["BlockStmt"]!),
        $["LoopOp"]!,
      ),

    LoopOp: () => semanticToken("keyword", choice("W", "W0", "W1", "W2", "W3", "W4", "W5", "W6")),

    BlockStmt: ($) => seq("[", optional(seq($["Statement"]!, repeat(seq(";", $["Statement"]!)), optional(";"))), "]"),

    GuardedStmt: ($) =>
      seq(
        field("condition", $["Expr"]!),
        semanticToken("operator", "->"),
        field("body", choice($["BlockStmt"]!, $["AssignStmt"]!, semanticToken("keyword", "Fin"))),
      ),

    AssignStmt: ($) =>
      seq(field("expr", $["Expr"]!), semanticToken("operator", "=>"), field("target", $["TargetRef"]!)),

    TargetRef: ($) =>
      choice(
        seq(semanticToken("variable", $["Identifier"]!, ["declaration"]), "[", $["ArgList"]!, "]"),
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
      ),

    ArgList: ($) => seq($["Expr"]!, repeat(seq(",", $["Expr"]!))),

    Expr: ($) =>
      seq($["AndExpr"]!, repeat(seq(semanticToken("operator", choice("|", "||", "or", "xor")), $["AndExpr"]!))),

    AndExpr: ($) => seq($["RelExpr"]!, repeat(seq(semanticToken("operator", choice("&", "&&", "and")), $["RelExpr"]!))),

    RelExpr: ($) =>
      seq(
        $["AddExpr"]!,
        optional(
          seq(semanticToken("operator", choice("<=", ">=", "<>", "/=", "==", "!=", "=", "<", ">")), $["AddExpr"]!),
        ),
      ),

    AddExpr: ($) => seq($["MulExpr"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["MulExpr"]!))),

    MulExpr: ($) => seq($["PowExpr"]!, repeat(seq(semanticToken("operator", choice("*", "/", "%")), $["PowExpr"]!))),

    PowExpr: ($) => seq($["UnaryExpr"]!, optional(seq(semanticToken("operator", choice("^", "**")), $["PowExpr"]!))),

    UnaryExpr: ($) =>
      choice(seq(semanticToken("operator", choice("+", "-", "!", "~", "not")), $["UnaryExpr"]!), $["Primary"]!),

    Primary: ($) =>
      choice(
        $["CallExpr"]!,
        $["SubscriptExpr"]!,
        $["NumberLiteral"]!,
        $["BooleanLiteral"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    CallExpr: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    SubscriptExpr: ($) => seq(field("target", semanticToken("variable", $["Identifier"]!)), "[", $["ArgList"]!, "]"),

    PlanId: () => semanticToken("keyword", /P[0-9]+(?:\.[0-9]+)?/),
    BooleanLiteral: () => semanticToken("keyword", choice("true", "false")),
    Identifier: () => semanticToken("variable", /[A-OQ-Za-z_][A-Za-z0-9_]*|P[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /\d+(?:\.\d+)?/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});
