// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { CplexLpErrorCode } from "./errors.js";
import { cplexLpIndexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for CPLEX LP & LINDO
 * algebraic optimization formats (`.lp`, `.ltx`, `.lindo`).
 */
export const cplexLpLanguage = language({
  name: "cplex-lp",
  fileExtensions: [".lp", ".ltx", ".lindo"],
  maturity: "beta",
  indexing: cplexLpIndexing,
  lsp: {
    fileExtensions: [".lp", ".ltx", ".lindo"],
  },
  errorCodes: CplexLpErrorCode,

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],

  conflicts: ($) => [
    [$["_OptRowName"]!, $["Identifier"]!],
    [$["SosConstraint"]!, $["Identifier"]!],
  ],

  rules: {
    Model: ($) =>
      seq(
        repeat(
          choice(
            $["TitleDirective"]!,
            $["ObjectiveSection"]!,
            $["ConstraintsSection"]!,
            $["BoundsSection"]!,
            $["GeneralsSection"]!,
            $["BinariesSection"]!,
            $["SemiContinuousSection"]!,
            $["SosSection"]!,
            $["LindoDirective"]!,
            $["EndSection"]!,
          ),
        ),
      ),

    _OptRowName: ($) => optional(seq(field("name", semanticToken("property", $["Identifier"]!, ["declaration"])), ":")),

    TitleDirective: ($) => seq($["TitleKeyword"]!, field("title", $["Identifier"]!)),

    ObjectiveSection: ($) =>
      seq(
        field("sense", choice($["MinimizeKeyword"]!, $["MaximizeKeyword"]!)),
        $["_OptRowName"]!,
        repeat(choice($["LinearTerm"]!, $["QuadraticBlock"]!)),
      ),

    ConstraintsSection: ($) => seq($["SubjectToKeyword"]!, repeat($["Constraint"]!)),

    Constraint: ($) =>
      seq(
        $["_OptRowName"]!,
        repeat(choice($["LinearTerm"]!, $["QuadraticBlock"]!)),
        field("operator", choice("<=", "<", ">=", ">", "=")),
        field("rhs", $["SignedNumber"]!),
      ),

    LinearTerm: ($) =>
      seq(optional($["Sign"]!), optional(seq($["NumberLiteral"]!, optional("*"))), field("variable", $["Identifier"]!)),

    QuadraticBlock: ($) =>
      seq(
        optional($["Sign"]!),
        "[",
        repeat($["QuadraticTerm"]!),
        "]",
        optional(seq("/", field("divisor", $["NumberLiteral"]!))),
      ),

    QuadraticTerm: ($) =>
      seq(
        optional($["Sign"]!),
        optional(seq($["NumberLiteral"]!, optional("*"))),
        field("var1", $["Identifier"]!),
        choice(seq("^", $["NumberLiteral"]!), seq("*", field("var2", $["Identifier"]!))),
      ),

    BoundsSection: ($) => seq($["BoundsKeyword"]!, repeat($["BoundStatement"]!)),

    BoundStatement: ($) =>
      choice(
        seq(field("variable", $["Identifier"]!), $["FreeKeyword"]!),
        seq(
          field("lower", $["BoundValue"]!),
          choice("<=", "<"),
          field("variable", $["Identifier"]!),
          optional(seq(choice("<=", "<"), field("upper", $["BoundValue"]!))),
        ),
        seq(field("variable", $["Identifier"]!), choice("<=", "<", ">=", ">", "="), field("bound", $["BoundValue"]!)),
      ),

    BoundValue: ($) => choice($["InfinityLiteral"]!, $["SignedNumber"]!),

    GeneralsSection: ($) => seq($["GeneralsKeyword"]!, repeat($["Identifier"]!)),

    BinariesSection: ($) => seq($["BinariesKeyword"]!, repeat($["Identifier"]!)),

    SemiContinuousSection: ($) => seq($["SemiContinuousKeyword"]!, repeat($["Identifier"]!)),

    SosSection: ($) => seq($["SosKeyword"]!, repeat($["SosConstraint"]!)),

    SosConstraint: ($) => seq($["_OptRowName"]!, field("sosType", $["SosType"]!), "::", repeat($["SosEntry"]!)),

    SosEntry: ($) => seq(field("variable", $["Identifier"]!), ":", field("weight", $["SignedNumber"]!)),

    LindoDirective: ($) =>
      choice(
        seq($["FreeKeyword"]!, field("variable", $["Identifier"]!)),
        seq($["SlbKeyword"]!, field("variable", $["Identifier"]!), field("value", $["BoundValue"]!)),
        seq($["SubKeyword"]!, field("variable", $["Identifier"]!), field("value", $["BoundValue"]!)),
        seq($["GinKeyword"]!, choice($["Identifier"]!, $["NumberLiteral"]!)),
        seq($["IntKeyword"]!, choice($["Identifier"]!, $["NumberLiteral"]!)),
      ),

    EndSection: ($) => $["EndKeyword"]!,

    SignedNumber: ($) => seq(optional($["Sign"]!), $["NumberLiteral"]!),
    Sign: () => semanticToken("operator", /[+-]/),
    NumberLiteral: () => semanticToken("number", /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/),
    InfinityLiteral: () => semanticToken("number", /[+-]?(?:[Ii][Nn][Ff][Ii][Nn][Ii][Tt][Yy]|[Ii][Nn][Ff])/),
    MinimizeKeyword: () =>
      semanticToken("keyword", /(?:[Mm][Ii][Nn][Ii][Mm][Ii][ZzSs][Ee]|[Mm][Ii][Nn][Ii][Mm][Uu][Mm]|[Mm][Ii][Nn])/),
    MaximizeKeyword: () =>
      semanticToken("keyword", /(?:[Mm][Aa][Xx][Ii][Mm][Ii][ZzSs][Ee]|[Mm][Aa][Xx][Ii][Mm][Uu][Mm]|[Mm][Aa][Xx])/),
    SubjectToKeyword: () =>
      semanticToken(
        "keyword",
        /(?:[Ss][Uu][Bb][Jj][Ee][Cc][Tt]\s+[Tt][Oo]|[Ss][Uu][Cc][Hh]\s+[Tt][Hh][Aa][Tt]|[Ss]\.[Tt]\.|[Ss][Tt])/,
      ),
    BoundsKeyword: () => semanticToken("keyword", /[Bb][Oo][Uu][Nn][Dd][Ss]?/),
    GeneralsKeyword: () => semanticToken("keyword", /(?:[Gg][Ee][Nn][Ee][Rr][Aa][Ll][Ss]?|[Gg][Ee][Nn])/),
    BinariesKeyword: () =>
      semanticToken("keyword", /(?:[Bb][Ii][Nn][Aa][Rr][Ii][Ee][Ss]|[Bb][Ii][Nn][Aa][Rr][Yy]|[Bb][Ii][Nn])/),
    SemiContinuousKeyword: () =>
      semanticToken("keyword", /(?:[Ss][Ee][Mm][Ii]-[Cc][Oo][Nn][Tt][Ii][Nn][Uu][Oo][Uu][Ss]|[Ss][Ee][Mm][Ii][Ss]?)/),
    SosKeyword: () => semanticToken("keyword", /[Ss][Oo][Ss]/),
    SosType: () => semanticToken("type", /[Ss][12]/),
    FreeKeyword: () => semanticToken("keyword", /[Ff][Rr][Ee][Ee]/),
    TitleKeyword: () => semanticToken("keyword", /[Tt][Ii][Tt][Ll][Ee]/),
    SlbKeyword: () => semanticToken("keyword", /[Ss][Ll][Bb]/),
    SubKeyword: () => semanticToken("keyword", /[Ss][Uu][Bb]/),
    GinKeyword: () => semanticToken("keyword", /[Gg][Ii][Nn]/),
    IntKeyword: () => semanticToken("keyword", /[Ii][Nn][Tt]/),
    EndKeyword: () => semanticToken("keyword", /[Ee][Nn][Dd]/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.#$@%&~]*/),
    Comment: () => semanticToken("comment", /(?:\\[^\r\n]*|![^\r\n]*)/),
  },
});
