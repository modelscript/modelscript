// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInEsterelLibrarySync } from "./catalog/library-package-adapter.js";
import { EsterelErrorCode } from "./errors.js";
import { esterelIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` specification for Esterel (.strl, .esterel).
 */
export const esterelLanguage = language({
  name: "esterel",
  fileExtensions: [".strl", ".esterel"],
  maturity: "beta",
  indexing: esterelIndexing,
  lsp: {
    fileExtensions: [".strl", ".esterel"],
  },
  errorCodes: EsterelErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["ModuleDecl"]!, $["Comment"]!)),

    ModuleDecl: ($) =>
      seq(
        semanticToken("keyword", "module"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        ":",
        repeat(choice($["InterfaceDecl"]!, $["Comment"]!)),
        optional(field("body", $["Statement"]!)),
        semanticToken("keyword", "end"),
        semanticToken("keyword", "module"),
        optional("."),
      ),

    InterfaceDecl: ($) => choice($["SignalInterfaceDecl"]!, $["RelationDecl"]!),

    SignalInterfaceDecl: ($) =>
      seq(
        field("direction", semanticToken("keyword", choice("input", "output", "inputoutput", "sensor"))),
        $["SignalItem"]!,
        repeat(seq(",", $["SignalItem"]!)),
        ";",
      ),

    SignalItem: ($) =>
      seq(
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        optional(seq(semanticToken("operator", ":="), $["LiteralValue"]!)),
        optional(seq(":", field("type", semanticToken("type", $["Identifier"]!)))),
      ),

    RelationDecl: ($) =>
      seq(semanticToken("keyword", "relation"), $["RelationItem"]!, repeat(seq(",", $["RelationItem"]!)), ";"),

    RelationItem: ($) =>
      choice(
        seq(
          $["Identifier"]!,
          semanticToken("operator", "#"),
          $["Identifier"]!,
          repeat(seq(semanticToken("operator", "#"), $["Identifier"]!)),
        ),
        seq($["Identifier"]!, semanticToken("operator", "=>"), $["Identifier"]!),
      ),

    Statement: ($) => choice($["ParallelStmt"]!, $["SequenceStmt"]!, $["AtomicStmt"]!),

    ParallelStmt: ($) => prec.left(1, seq($["Statement"]!, semanticToken("operator", "||"), $["Statement"]!)),

    SequenceStmt: ($) => prec.left(2, seq($["Statement"]!, ";", $["Statement"]!)),

    AtomicStmt: ($) =>
      choice(
        $["GroupStmt"]!,
        $["NothingStmt"]!,
        $["PauseStmt"]!,
        $["HaltStmt"]!,
        $["EmitStmt"]!,
        $["SustainStmt"]!,
        $["PresentStmt"]!,
        $["AwaitStmt"]!,
        $["LoopStmt"]!,
        $["EveryStmt"]!,
        $["AbortStmt"]!,
        $["SuspendStmt"]!,
        $["TrapStmt"]!,
        $["ExitStmt"]!,
        $["LocalSignalStmt"]!,
        $["RunStmt"]!,
      ),

    GroupStmt: ($) => choice(seq("[", $["Statement"]!, "]"), seq("(", $["Statement"]!, ")")),

    NothingStmt: () => semanticToken("keyword", "nothing"),
    PauseStmt: () => semanticToken("keyword", "pause"),
    HaltStmt: () => semanticToken("keyword", "halt"),

    EmitStmt: ($) =>
      seq(
        semanticToken("keyword", "emit"),
        field("signal", semanticToken("variable", $["Identifier"]!)),
        optional(seq("(", $["LiteralValue"]!, ")")),
      ),

    SustainStmt: ($) =>
      seq(
        semanticToken("keyword", "sustain"),
        field("signal", semanticToken("variable", $["Identifier"]!)),
        optional(seq("(", $["LiteralValue"]!, ")")),
      ),

    PresentStmt: ($) =>
      seq(
        semanticToken("keyword", "present"),
        field("condition", $["SignalExpr"]!),
        optional(seq(semanticToken("keyword", "then"), field("thenBranch", $["Statement"]!))),
        optional(seq(semanticToken("keyword", "else"), field("elseBranch", $["Statement"]!))),
        semanticToken("keyword", "end"),
        optional(semanticToken("keyword", "present")),
      ),

    AwaitStmt: ($) =>
      seq(
        semanticToken("keyword", "await"),
        optional(semanticToken("keyword", "immediate")),
        optional($["NumberLiteral"]!),
        field("trigger", $["SignalExpr"]!),
        optional(
          seq(
            semanticToken("keyword", "do"),
            field("body", $["Statement"]!),
            semanticToken("keyword", "end"),
            optional(semanticToken("keyword", "await")),
          ),
        ),
      ),

    LoopStmt: ($) =>
      seq(
        semanticToken("keyword", "loop"),
        field("body", $["Statement"]!),
        choice(
          seq(semanticToken("keyword", "each"), field("reset", $["SignalExpr"]!)),
          seq(semanticToken("keyword", "end"), optional(semanticToken("keyword", "loop"))),
        ),
      ),

    EveryStmt: ($) =>
      seq(
        semanticToken("keyword", "every"),
        optional(semanticToken("keyword", "immediate")),
        field("trigger", $["SignalExpr"]!),
        semanticToken("keyword", "do"),
        field("body", $["Statement"]!),
        semanticToken("keyword", "end"),
        optional(semanticToken("keyword", "every")),
      ),

    AbortStmt: ($) =>
      seq(
        optional(semanticToken("keyword", "weak")),
        semanticToken("keyword", "abort"),
        field("body", $["Statement"]!),
        semanticToken("keyword", "when"),
        optional(semanticToken("keyword", "immediate")),
        optional($["NumberLiteral"]!),
        field("trigger", $["SignalExpr"]!),
        choice(
          seq(
            semanticToken("keyword", "do"),
            field("handler", $["Statement"]!),
            semanticToken("keyword", "end"),
            optional(semanticToken("keyword", "abort")),
          ),
          seq(semanticToken("keyword", "end"), optional(semanticToken("keyword", "abort"))),
        ),
      ),

    SuspendStmt: ($) =>
      seq(
        semanticToken("keyword", "suspend"),
        field("body", $["Statement"]!),
        semanticToken("keyword", "when"),
        optional(semanticToken("keyword", "immediate")),
        field("trigger", $["SignalExpr"]!),
        semanticToken("keyword", "end"),
        optional(semanticToken("keyword", "suspend")),
      ),

    TrapStmt: ($) =>
      seq(
        semanticToken("keyword", "trap"),
        semanticToken("class", $["Identifier"]!, ["declaration"]),
        repeat(seq(",", semanticToken("class", $["Identifier"]!, ["declaration"]))),
        semanticToken("keyword", "in"),
        field("body", $["Statement"]!),
        repeat(
          seq(
            semanticToken("keyword", "handle"),
            semanticToken("class", $["Identifier"]!),
            semanticToken("keyword", "do"),
            $["Statement"]!,
          ),
        ),
        semanticToken("keyword", "end"),
        optional(semanticToken("keyword", "trap")),
      ),

    ExitStmt: ($) => seq(semanticToken("keyword", "exit"), field("trap", semanticToken("class", $["Identifier"]!))),

    LocalSignalStmt: ($) =>
      seq(
        semanticToken("keyword", "signal"),
        $["SignalItem"]!,
        repeat(seq(",", $["SignalItem"]!)),
        semanticToken("keyword", "in"),
        field("body", $["Statement"]!),
        semanticToken("keyword", "end"),
        optional(semanticToken("keyword", "signal")),
      ),

    RunStmt: ($) =>
      seq(
        semanticToken("keyword", "run"),
        field("module", semanticToken("class", $["Identifier"]!)),
        optional(
          seq(
            "[",
            repeat(
              seq(
                optional(semanticToken("keyword", "signal")),
                $["Identifier"]!,
                semanticToken("operator", "/"),
                $["Identifier"]!,
                optional(","),
              ),
            ),
            "]",
          ),
        ),
      ),

    SignalExpr: ($) =>
      choice(
        prec.left(1, seq($["SignalExpr"]!, semanticToken("keyword", "or"), $["SignalExpr"]!)),
        prec.left(2, seq($["SignalExpr"]!, semanticToken("keyword", "and"), $["SignalExpr"]!)),
        prec.right(3, seq(semanticToken("keyword", "not"), $["SignalExpr"]!)),
        seq("(", $["SignalExpr"]!, ")"),
        semanticToken("keyword", "tick"),
        $["Identifier"]!,
      ),

    LiteralValue: ($) => choice($["NumberLiteral"]!, $["StringLiteral"]!, $["Identifier"]!),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"/),
    Comment: () => semanticToken("comment", /%(?:\{([^}]|\}+[^}%])*\}+%|[^\n]*)/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInEsterelLibrarySync();
