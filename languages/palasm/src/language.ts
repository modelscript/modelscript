// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { PalasmErrorCode } from "./errors.js";
import { palasmIndexing } from "./indexing.js";

function ci(word: string): RegExp {
  return new RegExp(
    word
      .split("")
      .map((c) => (/[a-zA-Z]/.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))
      .join(""),
  );
}

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * PALASM / ABEL / CUPL (1978–1983, MMI / Data I/O / Assisted Technology).
 */
export const palasmLanguage = language({
  name: "palasm",
  fileExtensions: [".pal", ".abl", ".pld", ".cupl"],
  maturity: "experimental",
  indexing: palasmIndexing,
  lsp: {
    fileExtensions: [".pal", ".abl", ".pld", ".cupl"],
  },
  errorCodes: PalasmErrorCode,

  conflicts: ($) => [[$["_OptionalChipDevice"]!, $["Identifier"]!]],

  extras: () => [/\s+/],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["ChipStmt"]!,
          $["ModuleStmt"]!,
          $["EndStmt"]!,
          $["TitleStmt"]!,
          $["DeviceStmt"]!,
          $["SectionHeader"]!,
          $["StateDiagramStmt"]!,
          $["PinStmt"]!,
          $["AbelPinDecl"]!,
          $["StateDecl"]!,
          $["StateBranchStmt"]!,
          $["EquationStmt"]!,
          $["Comment"]!,
        ),
      ),

    ChipStmt: ($) =>
      seq(
        semanticToken("keyword", ci("CHIP")),
        field("name", semanticToken("class", $["Identifier"]!, ["declaration"])),
        field("device", $["_OptionalChipDevice"]!),
      ),

    _OptionalChipDevice: ($) => optional(semanticToken("type", $["Identifier"]!)),

    ModuleStmt: ($) =>
      seq(
        semanticToken("keyword", ci("MODULE")),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
      ),

    EndStmt: () => seq(semanticToken("keyword", ci("END")), optional(";")),

    TitleStmt: () => seq(semanticToken("keyword", ci("TITLE")), semanticToken("string", /[^\r\n]*/)),

    DeviceStmt: ($) =>
      seq(
        semanticToken("keyword", choice(ci("DEVICE"), ci("PARTNO"), ci("NAME"))),
        choice($["StringLiteral"]!, $["Identifier"]!),
        optional(";"),
      ),

    SectionHeader: () =>
      seq(semanticToken("keyword", choice(ci("EQUATIONS"), ci("TRUTH_TABLE"), ci("TEST_VECTORS"))), optional(";")),

    StateDiagramStmt: ($) =>
      seq(
        semanticToken("keyword", ci("STATE_DIAGRAM")),
        field("stateVar", semanticToken("variable", $["Identifier"]!)),
        optional(";"),
      ),

    PinStmt: ($) =>
      seq(
        semanticToken("keyword", ci("PIN")),
        field("pinNumber", $["NumberLiteral"]!),
        optional(semanticToken("operator", "=")),
        field("signal", $["SignalRef"]!),
        optional($["PinMode"]!),
        optional(";"),
      ),

    AbelPinDecl: ($) =>
      seq(
        field("signals", $["SignalList"]!),
        semanticToken("keyword", choice(ci("PIN"), ci("NODE"))),
        $["NumberList"]!,
        optional(seq(semanticToken("keyword", ci("ISTYPE")), $["StringLiteral"]!)),
        optional(";"),
      ),

    StateDecl: ($) =>
      seq(
        semanticToken("keyword", ci("STATE")),
        field("state", semanticToken("enumMember", $["Identifier"]!, ["declaration"])),
        ":",
      ),

    StateBranchStmt: ($) =>
      choice(
        seq(
          semanticToken("keyword", ci("IF")),
          $["BoolExpr"]!,
          semanticToken("keyword", ci("THEN")),
          $["Identifier"]!,
          optional(seq(semanticToken("keyword", ci("ELSE")), $["Identifier"]!)),
          optional(";"),
        ),
        seq(semanticToken("keyword", ci("GOTO")), $["Identifier"]!, optional(";")),
      ),

    EquationStmt: ($) =>
      seq(
        field("lhs", $["SignalRef"]!),
        optional(seq(".", $["Identifier"]!)),
        semanticToken("operator", choice(":=", "=")),
        field("rhs", $["BoolExpr"]!),
        optional(";"),
      ),

    BoolExpr: ($) => seq($["XorExpr"]!, repeat(seq(semanticToken("operator", choice("+", "#")), $["XorExpr"]!))),

    XorExpr: ($) =>
      seq($["AndExpr"]!, repeat(seq(semanticToken("operator", choice(":+:", ":$:", "$")), $["AndExpr"]!))),

    AndExpr: ($) => seq($["UnaryExpr"]!, repeat(seq(semanticToken("operator", choice("*", "&")), $["UnaryExpr"]!))),

    UnaryExpr: ($) => choice(seq(semanticToken("operator", choice("/", "!")), $["UnaryExpr"]!), $["PrimaryExpr"]!),

    PrimaryExpr: ($) =>
      choice(
        $["NumberLiteral"]!,
        seq($["Identifier"]!, optional(seq(".", $["Identifier"]!))),
        seq("(", $["BoolExpr"]!, ")"),
      ),

    SignalList: ($) => seq($["SignalRef"]!, repeat(seq(",", $["SignalRef"]!))),

    NumberList: ($) => seq($["NumberLiteral"]!, repeat(seq(",", $["NumberLiteral"]!))),

    SignalRef: ($) =>
      seq(
        optional(semanticToken("operator", choice("/", "!"))),
        semanticToken("variable", $["Identifier"]!, ["declaration"]),
      ),

    PinMode: () => semanticToken("type", choice(ci("COMBINATORIAL"), ci("REGISTERED"))),

    StringLiteral: () => semanticToken("string", /'[^'\r\n]*'/),

    NumberLiteral: () => semanticToken("number", /-?\d+/),

    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    Comment: () =>
      semanticToken("comment", /(?:;[ \t]*[^\s\r\n][^\r\n]*|\/\/[^\r\n]*|"[^"\r\n]*"?|\/\*([^*]|\*+[^*/])*\*+\/)/),
  },
});
