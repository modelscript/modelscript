// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { EdtfErrorCode } from "./errors.js";

/**
 * ISO 8601-2 Extended Date/Time Format (EDTF) language specification (`.edtf`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const edtfLanguage = language({
  name: "edtf",
  displayName: "ISO 8601-2 EDTF",
  fileExtensions: [".edtf"],
  maturity: "experimental",
  errorCodes: EdtfErrorCode,
  lsp: {
    fileExtensions: [".edtf"],
    folding: ["SetExpr", "ListExpr"],
    outline: ["EdtfItem"],
  },

  extras: () => [/[ \t]+/, semanticToken("comment", /#[^\r\n]*/)],

  rules: {
    Document: ($) => seq(repeat(seq(optional($["EdtfItem"]!), $["_newline"]!)), optional($["EdtfItem"]!)),

    EdtfItem: ($) => choice($["Interval"]!, $["SetExpr"]!, $["ListExpr"]!, $["DateExpr"]!),

    Interval: ($) =>
      choice(
        seq(
          field("start", $["DateExpr"]!),
          semanticToken("operator", "/"),
          optional(field("end", choice($["OpenBound"]!, $["DateExpr"]!))),
        ),
        seq(
          field("start", $["OpenBound"]!),
          semanticToken("operator", "/"),
          optional(field("end", choice($["OpenBound"]!, $["DateExpr"]!))),
        ),
        seq(semanticToken("operator", "/"), field("end", choice($["OpenBound"]!, $["DateExpr"]!))),
      ),

    OpenBound: ($) => seq(semanticToken("operator", ".."), optional($["QualifierSeq"]!)),

    SetExpr: ($) => seq("[", optional($["SetMemberList"]!), "]"),

    ListExpr: ($) => seq("{", optional($["SetMemberList"]!), "}"),

    SetMemberList: ($) => seq($["SetMember"]!, repeat(seq(",", $["SetMember"]!))),

    SetMember: ($) => choice($["DateRangeMember"]!, $["OpenRangeLeft"]!, $["OpenRangeRight"]!, $["DateExpr"]!),

    DateRangeMember: ($) =>
      seq(field("start", $["DateExpr"]!), semanticToken("operator", ".."), field("end", $["DateExpr"]!)),

    OpenRangeLeft: ($) => seq(semanticToken("operator", ".."), field("end", $["DateExpr"]!)),

    OpenRangeRight: ($) => seq(field("start", $["DateExpr"]!), semanticToken("operator", "..")),

    DateExpr: ($) =>
      choice(
        $["LongYearExpr"]!,
        seq(
          field("year", $["YearPart"]!),
          optional(seq(field("month", $["MonthPart"]!), optional(field("day", $["DayPart"]!)))),
          optional(field("time", $["TimeSuffix"]!)),
        ),
      ),

    LongYearExpr: ($) => seq(optional($["QualifierSeq"]!), $["LONG_YEAR"]!, optional($["QualifierSeq"]!)),

    YearPart: ($) =>
      seq(
        optional(field("prefixQual", $["QualifierSeq"]!)),
        optional("-"),
        $["FourChars"]!,
        optional(field("suffixQual", $["QualifierSeq"]!)),
      ),

    MonthPart: ($) =>
      seq(
        "-",
        optional(field("prefixQual", $["QualifierSeq"]!)),
        $["TwoChars"]!,
        optional(field("suffixQual", $["QualifierSeq"]!)),
      ),

    DayPart: ($) =>
      seq(
        "-",
        optional(field("prefixQual", $["QualifierSeq"]!)),
        $["TwoChars"]!,
        optional(field("suffixQual", $["QualifierSeq"]!)),
      ),

    QualifierSeq: () => semanticToken("operator", /[?~%]+/),

    LONG_YEAR: () => semanticToken("number", /Y-?\d{5,}/),
    FourChars: () => semanticToken("number", /[0-9X]{4}/),
    TwoChars: () => semanticToken("number", /[0-9X]{2}/),
    TimeSuffix: () => semanticToken("string", /T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?/),
    _newline: () => /\r?\n/,
  },
});

export default edtfLanguage;
