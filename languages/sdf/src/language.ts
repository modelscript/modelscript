// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { SdfErrorCode } from "./errors.js";
import { sdfIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * IEEE 1497 Standard Delay Format (SDF).
 */
export const sdfLanguage = language({
  name: "sdf",
  displayName: "Standard Delay Format (SDF)",
  fileExtensions: [".sdf", ".sdf3"],
  maturity: "experimental",
  indexing: sdfIndexing,
  lsp: {
    fileExtensions: [".sdf", ".sdf3"],
    folding: ["DelayFile", "CellDecl", "DelayBlock", "TimingCheckBlock"],
    outline: ["DelayFile", "CellDecl"],
  },
  errorCodes: SdfErrorCode,

  extras: () => [
    /\s+/,
    semanticToken("comment", /\/\/[^\r\n]*/),
    semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  ],

  rules: {
    Program: ($) => repeat($["DelayFile"]!),

    DelayFile: ($) => seq("(", semanticToken("keyword", "DELAYFILE"), repeat($["DelayFileItem"]!), ")"),

    DelayFileItem: ($) => choice($["HeaderClause"]!, $["CellDecl"]!),

    HeaderClause: ($) =>
      choice($["SdfVersionClause"]!, $["DesignClause"]!, $["TimescaleClause"]!, $["GenericHeaderClause"]!),

    SdfVersionClause: ($) =>
      seq("(", semanticToken("keyword", "SDFVERSION"), field("version", $["QuotedString"]!), ")"),

    DesignClause: ($) => seq("(", semanticToken("keyword", "DESIGN"), field("design", $["QuotedString"]!), ")"),

    TimescaleClause: ($) =>
      seq("(", semanticToken("keyword", "TIMESCALE"), $["NumberLiteral"]!, optional($["Identifier"]!), ")"),

    GenericHeaderClause: ($) =>
      seq(
        "(",
        field(
          "keyword",
          semanticToken(
            "keyword",
            choice("DATE", "VENDOR", "PROGRAM", "VERSION", "DIVIDER", "VOLTAGE", "PROCESS", "TEMPERATURE"),
          ),
        ),
        repeat($["HeaderValue"]!),
        ")",
      ),

    HeaderValue: ($) => choice($["DelayTriple"]!, $["QuotedString"]!, $["NumberLiteral"]!, $["Identifier"]!, "/"),

    CellDecl: ($) => seq("(", semanticToken("keyword", "CELL"), repeat($["CellItem"]!), ")"),

    CellItem: ($) => choice($["CellTypeClause"]!, $["InstanceClause"]!, $["DelayBlock"]!, $["TimingCheckBlock"]!),

    CellTypeClause: ($) =>
      seq("(", semanticToken("keyword", "CELLTYPE"), field("cellType", semanticToken("type", $["QuotedString"]!)), ")"),

    InstanceClause: ($) =>
      seq(
        "(",
        semanticToken("keyword", "INSTANCE"),
        optional(field("instance", semanticToken("variable", choice($["Identifier"]!, $["QuotedString"]!, "*")))),
        ")",
      ),

    DelayBlock: ($) => seq("(", semanticToken("keyword", "DELAY"), repeat($["DelaySubBlock"]!), ")"),

    DelaySubBlock: ($) =>
      seq("(", semanticToken("keyword", choice("ABSOLUTE", "INCREMENT")), repeat($["TimingSpec"]!), ")"),

    TimingSpec: ($) => choice($["IoPathSpec"]!, $["InterconnectSpec"]!, $["PortSpec"]!, $["DeviceSpec"]!),

    IoPathSpec: ($) =>
      seq(
        "(",
        semanticToken("keyword", "IOPATH"),
        field("input", $["PortExpr"]!),
        field("output", $["PortExpr"]!),
        repeat($["DelayValue"]!),
        ")",
      ),

    InterconnectSpec: ($) =>
      seq(
        "(",
        semanticToken("keyword", "INTERCONNECT"),
        field("from", $["PortExpr"]!),
        field("to", $["PortExpr"]!),
        repeat($["DelayValue"]!),
        ")",
      ),

    PortSpec: ($) =>
      seq("(", semanticToken("keyword", "PORT"), field("port", $["PortExpr"]!), repeat($["DelayValue"]!), ")"),

    DeviceSpec: ($) =>
      seq(
        "(",
        semanticToken("keyword", "DEVICE"),
        choice(seq($["PortExpr"]!, repeat($["DelayValue"]!), ")"), seq(repeat1($["DelayValue"]!), ")"), ")"),
      ),

    TimingCheckBlock: ($) => seq("(", semanticToken("keyword", "TIMINGCHECK"), repeat($["TimingCheckSpec"]!), ")"),

    TimingCheckSpec: ($) =>
      seq(
        "(",
        field(
          "check",
          semanticToken(
            "keyword",
            choice("SETUP", "HOLD", "SETUPHOLD", "RECOVERY", "REMOVAL", "WIDTH", "PERIOD", "SKEW", "NOCHANGE"),
          ),
        ),
        field("dataPort", $["PortExpr"]!),
        choice(seq($["PortExpr"]!, repeat($["DelayValue"]!), ")"), seq(repeat1($["DelayValue"]!), ")"), ")"),
      ),

    PortExpr: ($) => choice($["EdgeSpec"]!, $["Identifier"]!),

    EdgeSpec: ($) => seq("(", semanticToken("keyword", choice("posedge", "negedge")), $["Identifier"]!, ")"),

    DelayValue: ($) => choice($["DelayTriple"]!, $["NumberLiteral"]!),

    DelayTriple: ($) =>
      seq(
        "(",
        optional($["NumberLiteral"]!),
        ":",
        optional($["NumberLiteral"]!),
        ":",
        optional($["NumberLiteral"]!),
        ")",
      ),

    Identifier: () => semanticToken("variable", /[A-Za-z_\\][A-Za-z0-9_.$/[\]\\-]*/),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    QuotedString: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),
  },
});

export default sdfLanguage;
