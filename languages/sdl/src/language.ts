// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInSdlLibrarySync } from "./catalog/library-package-adapter.js";
import { SdlErrorCode } from "./errors.js";
import { sdlIndexing } from "./indexing.js";

/**
 * DSL language specification for ITU-T Z.100 SDL-88 (.sdl, .pr, .sdl88).
 */
export const sdlLanguage = language({
  name: "sdl",
  fileExtensions: [".sdl", ".pr", ".sdl88"],
  maturity: "beta",
  indexing: sdlIndexing,
  lsp: {
    fileExtensions: [".sdl", ".pr", ".sdl88"],
  },
  errorCodes: SdlErrorCode,

  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $["Comment"]!)],

  rules: {
    Specification: ($) => repeat($["SystemDef"]!),

    SystemDef: ($) =>
      seq(
        semanticToken("keyword", "SYSTEM"),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
        ";",
        repeat(choice($["SignalDef"]!, $["ChannelDef"]!, $["BlockDef"]!)),
        semanticToken("keyword", "ENDSYSTEM"),
        optional(semanticToken("namespace", $["Identifier"]!)),
        ";",
      ),

    SignalDef: ($) =>
      seq(semanticToken("keyword", "SIGNAL"), $["SignalItem"]!, repeat(seq(",", $["SignalItem"]!)), ";"),

    SignalItem: ($) =>
      seq(
        field("name", semanticToken("type", $["Identifier"]!, ["declaration"])),
        optional(
          seq(
            "(",
            semanticToken("type", $["Identifier"]!),
            repeat(seq(",", semanticToken("type", $["Identifier"]!))),
            ")",
          ),
        ),
      ),

    ChannelDef: ($) =>
      seq(
        semanticToken("keyword", "CHANNEL"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        optional(semanticToken("keyword", "NODELAY")),
        repeat($["ChannelPath"]!),
        semanticToken("keyword", "ENDCHANNEL"),
        optional(semanticToken("property", $["Identifier"]!)),
        ";",
      ),

    ChannelPath: ($) =>
      seq(
        semanticToken("keyword", "FROM"),
        field("from", semanticToken("class", $["Identifier"]!)),
        semanticToken("keyword", "TO"),
        field("to", semanticToken("class", $["Identifier"]!)),
        semanticToken("keyword", "WITH"),
        semanticToken("type", $["Identifier"]!),
        repeat(seq(",", semanticToken("type", $["Identifier"]!))),
        ";",
      ),

    BlockDef: ($) =>
      seq(
        semanticToken("keyword", "BLOCK"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        ";",
        repeat(choice($["SignalDef"]!, $["SignalRouteDef"]!, $["ConnectDef"]!, $["ProcessDef"]!)),
        semanticToken("keyword", "ENDBLOCK"),
        optional(semanticToken("class", $["Identifier"]!)),
        ";",
      ),

    SignalRouteDef: ($) =>
      seq(
        semanticToken("keyword", "SIGNALROUTE"),
        field("name", semanticToken("property", $["Identifier"]!, ["declaration"])),
        repeat($["ChannelPath"]!),
      ),

    ConnectDef: ($) =>
      seq(
        semanticToken("keyword", "CONNECT"),
        field("channel", semanticToken("property", $["Identifier"]!)),
        semanticToken("keyword", "AND"),
        semanticToken("property", $["Identifier"]!),
        repeat(seq(",", semanticToken("property", $["Identifier"]!))),
        ";",
      ),

    ProcessDef: ($) =>
      seq(
        semanticToken("keyword", "PROCESS"),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        optional(seq("(", $["NumberLiteral"]!, optional(seq(",", $["NumberLiteral"]!)), ")")),
        ";",
        repeat(choice($["DclDef"]!, $["TimerDef"]!, $["StartDef"]!, $["StateDef"]!)),
        semanticToken("keyword", "ENDPROCESS"),
        optional(semanticToken("class", $["Identifier"]!)),
        ";",
      ),

    DclDef: ($) =>
      seq(
        semanticToken("keyword", "DCL"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        field("sort", semanticToken("type", $["Identifier"]!)),
        optional(seq(semanticToken("operator", ":="), $["Expr"]!)),
        ";",
      ),

    TimerDef: ($) =>
      seq(
        semanticToken("keyword", "TIMER"),
        field("name", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        repeat(seq(",", semanticToken("variable", $["Identifier"]!, ["declaration"]))),
        ";",
      ),

    StartDef: ($) => seq(semanticToken("keyword", "START"), ";", $["Transition"]!),

    StateDef: ($) =>
      seq(
        semanticToken("keyword", "STATE"),
        field(
          "name",
          choice(semanticToken("enumMember", $["Identifier"]!, ["declaration"]), semanticToken("operator", "*")),
        ),
        repeat(seq(",", semanticToken("enumMember", $["Identifier"]!, ["declaration"]))),
        ";",
        repeat($["InputDef"]!),
        optional(
          seq(semanticToken("keyword", "ENDSTATE"), optional(semanticToken("enumMember", $["Identifier"]!)), ";"),
        ),
      ),

    InputDef: ($) =>
      seq(
        semanticToken("keyword", "INPUT"),
        field("signal", semanticToken("type", $["Identifier"]!)),
        optional(seq("(", $["Identifier"]!, repeat(seq(",", $["Identifier"]!)), ")")),
        ";",
        $["Transition"]!,
      ),

    Transition: ($) =>
      seq(
        repeat(choice($["OutputAction"]!, $["TaskAction"]!, $["SetAction"]!, $["ResetAction"]!, $["DecisionAction"]!)),
        optional($["Terminator"]!),
      ),

    OutputAction: ($) =>
      seq(
        semanticToken("keyword", "OUTPUT"),
        field("signal", semanticToken("type", $["Identifier"]!)),
        optional(seq("(", $["Expr"]!, repeat(seq(",", $["Expr"]!)), ")")),
        optional(seq(semanticToken("keyword", "TO"), $["Identifier"]!)),
        optional(seq(semanticToken("keyword", "VIA"), semanticToken("property", $["Identifier"]!))),
        ";",
      ),

    TaskAction: ($) => seq(semanticToken("keyword", "TASK"), $["Assignment"]!, repeat(seq(",", $["Assignment"]!)), ";"),

    Assignment: ($) =>
      seq(field("target", $["Identifier"]!), semanticToken("operator", ":="), field("value", $["Expr"]!)),

    SetAction: ($) =>
      seq(
        semanticToken("keyword", "SET"),
        "(",
        $["Expr"]!,
        ",",
        field("timer", semanticToken("variable", $["Identifier"]!)),
        ")",
        ";",
      ),

    ResetAction: ($) =>
      seq(
        semanticToken("keyword", "RESET"),
        "(",
        field("timer", semanticToken("variable", $["Identifier"]!)),
        ")",
        ";",
      ),

    DecisionAction: ($) =>
      seq(
        semanticToken("keyword", "DECISION"),
        $["Expr"]!,
        ";",
        repeat($["DecisionBranch"]!),
        semanticToken("keyword", "ENDDECISION"),
        ";",
      ),

    DecisionBranch: ($) =>
      seq(choice(seq("(", $["Expr"]!, ")"), semanticToken("keyword", "ELSE")), ":", $["Transition"]!),

    Terminator: ($) =>
      choice(
        seq(
          semanticToken("keyword", "NEXTSTATE"),
          field("target", choice(semanticToken("enumMember", $["Identifier"]!), semanticToken("operator", "-"))),
          ";",
        ),
        seq(semanticToken("keyword", "STOP"), ";"),
      ),

    Expr: ($) =>
      seq(
        $["Atom"]!,
        repeat(
          seq(
            semanticToken("operator", choice("+", "-", "*", "/", "MOD", "=", "/=", "<", "<=", ">", ">=", "AND", "OR")),
            $["Atom"]!,
          ),
        ),
      ),

    Atom: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["StringLiteral"]!,
        semanticToken("keyword", "NOW"),
        semanticToken("keyword", "TRUE"),
        semanticToken("keyword", "FALSE"),
        seq(semanticToken("operator", "NOT"), $["Atom"]!),
        seq("(", $["Expr"]!, ")"),
        $["Identifier"]!,
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () => semanticToken("number", /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/),
    StringLiteral: () => semanticToken("string", /'[^']*'|"[^"]*"/),
    Comment: () => semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInSdlLibrarySync();
