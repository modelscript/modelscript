// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSimscriptLibrarySync } from "./catalog/library-package-adapter.js";
import { SimscriptErrorCode } from "./errors.js";
import { simscriptIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for SIMSCRIPT II.5
 * (RAND Discrete-Event Simulation Language, 1962-1968).
 */
export const simscriptLanguage = language({
  name: "simscript",
  fileExtensions: [".sim", ".simscript", ".s25"],
  maturity: "beta",
  indexing: simscriptIndexing,
  lsp: {
    fileExtensions: [".sim", ".simscript", ".s25"],
  },
  errorCodes: SimscriptErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["PreambleSection"]!,
          $["MainSection"]!,
          $["ProcessSection"]!,
          $["EventSection"]!,
          $["RoutineSection"]!,
          $["Comment"]!,
        ),
      ),

    PreambleSection: ($) =>
      seq(
        semanticToken("keyword", "PREAMBLE"),
        repeat(
          choice(
            $["PreambleGroupHeader"]!,
            $["EveryDeclaration"]!,
            $["IncludeDeclaration"]!,
            $["DefineDeclaration"]!,
            $["TallyDeclaration"]!,
            $["AccumulateDeclaration"]!,
            $["Comment"]!,
          ),
        ),
        semanticToken("keyword", "END"),
      ),

    PreambleGroupHeader: () =>
      semanticToken(
        "keyword",
        choice(
          seq("TEMPORARY", "ENTITIES"),
          seq("PERMANENT", "ENTITIES"),
          "PROCESSES",
          "RESOURCES",
          seq("EVENT", "NOTICES"),
        ),
      ),

    EveryDeclaration: ($) =>
      seq(
        semanticToken("keyword", "EVERY"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        repeat(choice($["HasClause"]!, $["OwnsClause"]!, $["BelongsToClause"]!)),
      ),

    HasClause: ($) =>
      seq(semanticToken("keyword", "HAS"), semanticToken("property", $["Identifier"]!, ["declaration"])),

    OwnsClause: ($) => seq(semanticToken("keyword", "OWNS"), semanticToken("property", $["Identifier"]!)),

    BelongsToClause: ($) =>
      seq(
        semanticToken("keyword", "BELONGS"),
        semanticToken("keyword", "TO"),
        semanticToken("class", $["Identifier"]!),
      ),

    IncludeDeclaration: ($) =>
      seq(semanticToken("keyword", "INCLUDE"), field("name", semanticToken("namespace", $["Identifier"]!))),

    DefineDeclaration: ($) =>
      seq(
        semanticToken("keyword", "DEFINE"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "AS"),
        optional(semanticToken("keyword", choice("A", "AN"))),
        semanticToken("type", choice("REAL", "INTEGER", "ALPHA", "TEXT", "FIFO", "LIFO", "RANKED")),
        semanticToken("keyword", choice("VARIABLE", "VARIABLES", "ARRAY", "SET")),
      ),

    TallyDeclaration: ($) =>
      seq(
        semanticToken("keyword", "TALLY"),
        field("stat", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "AS"),
        optional(semanticToken("keyword", "THE")),
        semanticToken("enumMember", choice("MEAN", "MAX", "MIN", "NUMBER", "SUM", "STD.DEV")),
        semanticToken("keyword", "OF"),
        field("target", semanticToken("variable", $["Identifier"]!)),
      ),

    AccumulateDeclaration: ($) =>
      seq(
        semanticToken("keyword", "ACCUMULATE"),
        field("stat", semanticToken("property", $["Identifier"]!, ["declaration"])),
        semanticToken("keyword", "AS"),
        optional(semanticToken("keyword", "THE")),
        semanticToken("enumMember", choice("MEAN", "MAX", "MIN", "STD.DEV")),
        semanticToken("keyword", "OF"),
        field("target", semanticToken("variable", $["Identifier"]!)),
      ),

    MainSection: ($) =>
      seq(
        semanticToken("keyword", "MAIN"),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    ProcessSection: ($) =>
      seq(
        semanticToken("keyword", "PROCESS"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    EventSection: ($) =>
      seq(
        semanticToken("keyword", "EVENT"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    RoutineSection: ($) =>
      seq(
        semanticToken("keyword", "ROUTINE"),
        field("name", semanticToken("function", $["Identifier"]!, ["declaration"])),
        repeat(choice($["Statement"]!, $["Comment"]!)),
        semanticToken("keyword", "END"),
      ),

    Statement: ($) =>
      choice(
        $["StartSimulationStmt"]!,
        $["CreateStmt"]!,
        $["DestroyStmt"]!,
        $["ActivateStmt"]!,
        $["ScheduleStmt"]!,
        $["WorkStmt"]!,
        $["WaitStmt"]!,
        $["RequestStmt"]!,
        $["RelinquishStmt"]!,
        $["FileStmt"]!,
        $["RemoveStmt"]!,
        $["LetStmt"]!,
        $["ReturnStmt"]!,
        $["StopStmt"]!,
      ),

    StartSimulationStmt: () => seq(semanticToken("keyword", "START"), semanticToken("keyword", "SIMULATION")),

    CreateStmt: ($) =>
      seq(
        semanticToken("keyword", "CREATE"),
        optional(semanticToken("keyword", choice("A", "AN", "EVERY"))),
        field("entity", semanticToken("class", $["Identifier"]!)),
        optional(seq("(", $["NumberLiteral"]!, ")")),
      ),

    DestroyStmt: ($) =>
      seq(
        semanticToken("keyword", "DESTROY"),
        optional(semanticToken("keyword", choice("THIS", "THE"))),
        field("entity", semanticToken("class", $["Identifier"]!)),
      ),

    ActivateStmt: ($) =>
      seq(
        semanticToken("keyword", "ACTIVATE"),
        optional(semanticToken("keyword", choice("A", "AN"))),
        field("process", semanticToken("class", $["Identifier"]!)),
        choice(
          semanticToken("keyword", "NOW"),
          seq(semanticToken("keyword", "IN"), $["Expr"]!, optional($["TimeUnit"]!)),
        ),
      ),

    ScheduleStmt: ($) =>
      seq(
        semanticToken("keyword", "SCHEDULE"),
        optional(semanticToken("keyword", choice("A", "AN"))),
        field("event", semanticToken("class", $["Identifier"]!)),
        choice(
          semanticToken("keyword", "NOW"),
          seq(semanticToken("keyword", "IN"), $["Expr"]!, optional($["TimeUnit"]!)),
        ),
      ),

    WorkStmt: ($) => seq(semanticToken("keyword", "WORK"), $["Expr"]!, optional($["TimeUnit"]!)),

    WaitStmt: ($) => seq(semanticToken("keyword", "WAIT"), $["Expr"]!, optional($["TimeUnit"]!)),

    RequestStmt: ($) =>
      seq(
        semanticToken("keyword", "REQUEST"),
        field("quantity", $["NumberLiteral"]!),
        field("resource", semanticToken("class", $["Identifier"]!)),
        optional(seq(semanticToken("keyword", "WITH"), semanticToken("keyword", "PRIORITY"), $["NumberLiteral"]!)),
      ),

    RelinquishStmt: ($) =>
      seq(
        semanticToken("keyword", "RELINQUISH"),
        field("quantity", $["NumberLiteral"]!),
        field("resource", semanticToken("class", $["Identifier"]!)),
      ),

    FileStmt: ($) =>
      seq(
        semanticToken("keyword", "FILE"),
        optional(semanticToken("keyword", choice("THIS", "THE"))),
        field("entity", $["Identifier"]!),
        semanticToken("keyword", "IN"),
        field("set", semanticToken("property", $["Identifier"]!)),
      ),

    RemoveStmt: ($) =>
      seq(
        semanticToken("keyword", "REMOVE"),
        optional(semanticToken("keyword", choice("FIRST", "LAST"))),
        field("entity", $["Identifier"]!),
        semanticToken("keyword", "FROM"),
        field("set", semanticToken("property", $["Identifier"]!)),
      ),

    LetStmt: ($) =>
      seq(
        semanticToken("keyword", "LET"),
        field("target", $["Identifier"]!),
        semanticToken("operator", "="),
        field("value", $["Expr"]!),
      ),

    ReturnStmt: () => semanticToken("keyword", "RETURN"),

    StopStmt: () => semanticToken("keyword", "STOP"),

    TimeUnit: () => semanticToken("type", choice("DAYS", "HOURS", "MINUTES", "SECONDS", "UNITS")),

    Expr: ($) => choice($["CallExpr"]!, $["NumberLiteral"]!, $["Identifier"]!),

    CallExpr: ($) =>
      seq(
        field("callee", semanticToken("function", $["Identifier"]!)),
        "(",
        optional(seq($["NumberLiteral"]!, repeat(seq(",", $["NumberLiteral"]!)))),
        ")",
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9._]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Comment: () => semanticToken("comment", /''[^\n]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSimscriptLibrarySync();
