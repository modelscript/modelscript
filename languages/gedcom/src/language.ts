// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";

/**
 * GEDCOM 5.5.1 / 7.0 genealogical data format language definition (`.ged`, `.gedcom`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const gedcomLanguage = language({
  name: "gedcom",
  displayName: "GEDCOM Genealogy",
  fileExtensions: [".ged", ".gedcom"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".ged", ".gedcom"],
    folding: ["GedcomLine"],
    outline: ["GedcomLine"],
  },

  extras: () => [],

  rules: {
    Document: ($) => seq(repeat($["BlankLine"]!), optional($["LinesFromHere"]!)),

    LinesFromHere: ($) =>
      seq($["GedcomLine"]!, optional(seq($["NEWLINE"]!, repeat($["BlankLine"]!), optional($["LinesFromHere"]!)))),

    BlankLine: ($) => choice($["NEWLINE"]!, $["BLANK_SPACE_NEWLINE"]!),

    GedcomLine: ($) =>
      seq(
        optional($["SPACE"]!),
        semanticToken("number", field("level", $["INT"]!)),
        $["SPACE"]!,
        optional(seq(semanticToken("type", field("xref", $["XREF"]!)), $["SPACE"]!)),
        semanticToken("keyword", field("tag", $["IDENT"]!)),
        optional(seq($["SPACE"]!, field("value", $["LineValue"]!))),
      ),

    LineValue: ($) => repeat(choice($["SPACE"]!, $["ValueAtom"]!)),

    ValueAtom: ($) => choice(semanticToken("type", $["XREF"]!), $["INT"]!, $["IDENT"]!, $["SYM"]!),

    NEWLINE: () => /\r?\n/,
    BLANK_SPACE_NEWLINE: () => /[ \t]+\r?\n/,
    SPACE: () => /[ \t]+/,
    XREF: () => /@[A-Za-z0-9_.:-]+@/,
    INT: () => /[0-9]+/,
    IDENT: () => /[A-Za-z_][A-Za-z0-9_]*/,
    SYM: () => /[^\r\n \t@A-Za-z0-9_]+/,
  },
});

export default gedcomLanguage;
