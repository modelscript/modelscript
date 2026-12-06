// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { Simula67ErrorCode } from "./errors.js";
import { simula67Indexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * SIMULA 67 (1967, Kristen Nygaard & Ole-Johan Dahl).
 */
export const simula67Language = language({
  name: "simula67",
  fileExtensions: [".sim67", ".sim"],
  maturity: "experimental",
  indexing: simula67Indexing,
  lsp: {
    fileExtensions: [".sim67", ".sim"],
  },
  errorCodes: Simula67ErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["SimulationKeyword"]!,
          $["ClassDecl"]!,
          $["ProcedureDecl"]!,
          $["VarDecl"]!,
          $["BlockStmt"]!,
          $["HoldStmt"]!,
          $["ActivateStmt"]!,
          $["PassivateStmt"]!,
          $["InspectStmt"]!,
          $["IfStmt"]!,
          $["WhileStmt"]!,
          $["AssignmentStmt"]!,
          $["CallStmt"]!,
          $["Comment"]!,
          ";",
        ),
      ),

    SimulationKeyword: () => semanticToken("keyword", "SIMULATION"),

    BlockStmt: ($) => seq(semanticToken("keyword", "BEGIN"), repeat($["StmtItem"]!), semanticToken("keyword", "END")),

    StmtItem: ($) => choice($["ClassDecl"]!, $["ProcedureDecl"]!, $["VarDecl"]!, $["Stmt"]!, $["Comment"]!, ";"),

    ClassDecl: ($) =>
      seq(
        optional(semanticToken("keyword", "PROCESS")),
        semanticToken("keyword", "CLASS"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional($["ParamList"]!),
      ),

    ProcedureDecl: ($) =>
      seq(
        optional($["TypeSpec"]!),
        semanticToken("keyword", "PROCEDURE"),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        optional($["ParamList"]!),
      ),

    VarDecl: ($) => seq($["TypeSpec"]!, $["IdentList"]!),

    TypeSpec: ($) =>
      choice(
        semanticToken("type", choice("REAL", "INTEGER", "BOOLEAN", "TEXT", "CHARACTER")),
        seq(semanticToken("type", "REF"), "(", semanticToken("class", $["Identifier"]!), ")"),
      ),

    ParamList: ($) => seq("(", optional($["IdentList"]!), ")"),

    IdentList: ($) =>
      seq(
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
      ),

    Stmt: ($) =>
      choice(
        $["BlockStmt"]!,
        $["HoldStmt"]!,
        $["ActivateStmt"]!,
        $["PassivateStmt"]!,
        $["InspectStmt"]!,
        $["IfStmt"]!,
        $["WhileStmt"]!,
        $["AssignmentStmt"]!,
        $["CallStmt"]!,
      ),

    HoldStmt: ($) => seq(semanticToken("keyword", "HOLD"), "(", field("duration", $["Expr"]!), ")"),

    ActivateStmt: ($) =>
      seq(
        semanticToken("keyword", choice("ACTIVATE", "REACTIVATE")),
        optional(semanticToken("keyword", "NEW")),
        field("target", semanticToken("variable", $["Identifier"]!)),
        optional(seq("(", optional($["ArgList"]!), ")")),
        optional(seq(semanticToken("keyword", choice("AT", "DELAY")), $["Expr"]!)),
        optional(semanticToken("keyword", "PRIOR")),
      ),

    PassivateStmt: () => semanticToken("keyword", "PASSIVATE"),

    InspectStmt: ($) =>
      seq(
        semanticToken("keyword", "INSPECT"),
        field("target", semanticToken("variable", $["Identifier"]!)),
        semanticToken("keyword", "DO"),
        $["Stmt"]!,
        optional(seq(semanticToken("keyword", "OTHERWISE"), $["Stmt"]!)),
      ),

    IfStmt: ($) => seq(semanticToken("keyword", "IF"), $["Expr"]!, semanticToken("keyword", "THEN"), $["Stmt"]!),

    WhileStmt: ($) => seq(semanticToken("keyword", "WHILE"), $["Expr"]!, semanticToken("keyword", "DO"), $["Stmt"]!),

    AssignmentStmt: ($) =>
      seq(field("target", $["LValue"]!), semanticToken("operator", choice(":=", ":-")), field("expr", $["Expr"]!)),

    CallStmt: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    LValue: ($) =>
      seq(semanticToken("variable", $["Identifier"]!), repeat(seq(".", semanticToken("property", $["Identifier"]!)))),

    ArgList: ($) => seq($["Expr"]!, repeat(seq(",", $["Expr"]!))),

    Expr: ($) => seq($["RelExpr"]!, repeat(seq(semanticToken("operator", choice("AND", "OR")), $["RelExpr"]!))),

    RelExpr: ($) =>
      seq(
        $["ArithExpr"]!,
        optional(seq(semanticToken("operator", choice("=", "<>", "<=", ">=", "<", ">")), $["ArithExpr"]!)),
      ),

    ArithExpr: ($) => seq($["Term"]!, repeat(seq(semanticToken("operator", choice("+", "-")), $["Term"]!))),

    Term: ($) => seq($["Factor"]!, repeat(seq(semanticToken("operator", choice("*", "/", "//")), $["Factor"]!))),

    Factor: ($) =>
      choice(
        seq(semanticToken("operator", choice("+", "-", "NOT")), $["Factor"]!),
        seq($["Primary"]!, optional(seq(semanticToken("operator", "**"), $["Factor"]!))),
      ),

    Primary: ($) =>
      choice(
        $["NewExpr"]!,
        $["CallExpr"]!,
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        $["BoolLiteral"]!,
        $["LValue"]!,
        seq("(", $["Expr"]!, ")"),
      ),

    NewExpr: ($) =>
      seq(
        semanticToken("keyword", "NEW"),
        semanticToken("class", $["Identifier"]!),
        optional(seq("(", optional($["ArgList"]!), ")")),
      ),

    CallExpr: ($) =>
      seq(field("callee", semanticToken("function", $["Identifier"]!)), "(", optional($["ArgList"]!), ")"),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eE&][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /"[^"]*"/),
    BoolLiteral: () => semanticToken("keyword", choice("TRUE", "FALSE", "NONE")),
    Comment: () => semanticToken("comment", /(?:[Cc][Oo][Mm][Mm][Ee][Nn][Tt]\b[^;]*;|![^;\r\n]*;?)/),
  },
});
