// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { BlifErrorCode } from "./errors.js";
import { blifIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for Berkeley BLIF
 * (Berkeley Logic Interchange Format, 1980s, UC Berkeley SIS).
 */
export const blifLanguage = language({
  name: "blif",
  fileExtensions: [".blif", ".mv"],
  maturity: "experimental",
  indexing: blifIndexing,
  lsp: {
    fileExtensions: [".blif", ".mv"],
  },
  errorCodes: BlifErrorCode,

  extras: ($) => [/[ \t\r\n\\]+/, $["Comment"]!],

  rules: {
    Program: ($) => repeat($["Statement"]!),

    Statement: ($) =>
      choice(
        $["ModelStmt"]!,
        $["InputsStmt"]!,
        $["OutputsStmt"]!,
        $["ClockStmt"]!,
        $["NamesStmt"]!,
        $["LatchStmt"]!,
        $["SubcktStmt"]!,
        $["ExdcStmt"]!,
        $["EndStmt"]!,
      ),

    ModelStmt: ($) =>
      seq(
        semanticToken("keyword", ".model"),
        field("name", semanticToken("namespace", $["SignalName"]!, ["declaration"])),
      ),

    InputsStmt: ($) => seq(semanticToken("keyword", ".inputs"), repeat($["SignalName"]!)),

    OutputsStmt: ($) => seq(semanticToken("keyword", ".outputs"), repeat($["SignalName"]!)),

    ClockStmt: ($) => seq(semanticToken("keyword", ".clock"), repeat($["SignalName"]!)),

    NamesStmt: ($) => seq(semanticToken("keyword", ".names"), repeat($["SignalName"]!), repeat($["CubeRow"]!)),

    CubeRow: ($) => $["LogicBits"]!,

    LatchStmt: ($) =>
      seq(
        semanticToken("keyword", ".latch"),
        field("input", $["SignalName"]!),
        field("output", $["SignalName"]!),
        optional(seq(field("type", $["SignalName"]!), field("control", $["SignalName"]!))),
        optional(field("init", choice($["LogicBits"]!, $["LatchInitExtra"]!))),
      ),

    SubcktStmt: ($) =>
      seq(
        semanticToken("keyword", ".subckt"),
        field("model", semanticToken("class", $["SignalName"]!)),
        repeat($["PortBinding"]!),
      ),

    PortBinding: ($) =>
      seq(field("formal", $["SignalName"]!), "=", field("actual", choice($["SignalName"]!, $["LogicBits"]!))),

    ExdcStmt: () => semanticToken("keyword", ".exdc"),

    EndStmt: () => semanticToken("keyword", ".end"),

    SignalName: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_[\]<>]*/),

    LogicBits: () => semanticToken("number", /[01-]+/),

    LatchInitExtra: () => semanticToken("number", /[23]/),

    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },
});
