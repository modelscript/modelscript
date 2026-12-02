// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInArinc429LibrarySync } from "./catalog/library-package-adapter.js";
import { Arinc429ErrorCode } from "./errors.js";
import { arinc429Indexing } from "./indexing.js";

/**
 * Declarative `@modelscript/dsl` language specification for ARINC 429
 * commercial avionics bus schema and trace files (`.a429`, `.arinc429`, `.429`).
 */
export const arinc429Language = language({
  name: "arinc429",
  fileExtensions: [".a429", ".arinc429", ".429"],
  maturity: "beta",
  indexing: arinc429Indexing,
  lsp: {
    fileExtensions: [".a429", ".arinc429", ".429"],
  },
  ui: {
    panels: [
      {
        id: "arinc429Editor",
        viewType: "modelscript.arinc429Editor",
        title: "ARINC 429 Avionics Bus & PFD Inspector",
        shortTitle: "ARINC 429",
        selector: ["*.a429", "*.arinc429", "*.429"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/Arinc429Panel.tsx",
        artifactViewTypes: ["arinc429", "a429"],
      },
    ],
  },

  errorCodes: Arinc429ErrorCode,

  conflicts: ($) => [[$["LabelDecl"]!, $["LabelAttr"]!]],

  rules: {
    Document: ($) =>
      repeat(choice($["BusDecl"]!, $["RateDecl"]!, $["LabelDecl"]!, $["FrameDecl"]!, $["WordDecl"]!, $["Comment"]!)),

    BusDecl: ($) =>
      seq(
        semanticToken("keyword", "BUS"),
        field("name", semanticToken("namespace", $["Identifier"]!, ["declaration"])),
      ),

    RateDecl: () =>
      seq(semanticToken("keyword", "RATE"), field("rate", semanticToken("enumMember", choice("HIGH", "LOW")))),

    LabelDecl: ($) =>
      seq(
        semanticToken("keyword", "LABEL"),
        field("octal", $["OctalLabel"]!),
        optional(field("name", semanticToken("class", $["Identifier"]!, ["declaration"]))),
        repeat($["LabelAttr"]!),
      ),

    LabelAttr: ($) =>
      choice(
        seq(
          semanticToken("keyword", "ENCODING"),
          field("encoding", semanticToken("enumMember", choice("BNR", "BCD", "DISCRETE"))),
        ),
        seq(semanticToken("keyword", "SDI"), field("sdi", $["NumberLiteral"]!)),
        seq(semanticToken("keyword", "RANGE"), field("range", $["NumberLiteral"]!)),
        seq(semanticToken("keyword", "RESOLUTION"), field("resolution", $["NumberLiteral"]!)),
        seq(
          semanticToken("keyword", "UNITS"),
          field("units", choice(semanticToken("type", $["Identifier"]!), $["StringLiteral"]!)),
        ),
        seq(semanticToken("keyword", "RATE"), field("rateHz", $["NumberLiteral"]!)),
        seq(semanticToken("keyword", "EQUIPMENT"), field("equipment", semanticToken("property", $["Identifier"]!))),
      ),

    FrameDecl: ($) =>
      seq(
        semanticToken("keyword", "FRAME"),
        optional(field("timestamp", $["NumberLiteral"]!)),
        optional(semanticToken("keyword", "WORD")),
        field("word", $["HexWord"]!),
      ),

    WordDecl: ($) => seq(semanticToken("keyword", "WORD"), field("word", $["HexWord"]!)),

    HexWord: () => semanticToken("number", /0[xX][0-9a-fA-F]{1,8}/),
    OctalLabel: () => semanticToken("number", /[0-7]{3}/),
    NumberLiteral: () => semanticToken("number", /-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"]*"/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_/-]*/),
    Comment: () => semanticToken("comment", /#[^\r\n]*/),
  },

  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!],
});

registerBuiltInArinc429LibrarySync();
