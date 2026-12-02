// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/smiles — Formal DSL Grammar Specification.
 *
 * Declarative SMILES/SMARTS & MDL Molfile/SDF grammar defined via @modelscript/dsl,
 * enabling compilation into native WebAssembly GLR parse tables and linear-memory CST.
 */

import { choice, field, language, repeat, semanticToken } from "@modelscript/dsl";

export const smilesGrammar = language({
  name: "Smiles",
  word: ($) => $.Identifier,
  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", $.CommentLine)],
  lsp: {
    folding: ["MoleculeEntry", "MolfileRecord"],
    outline: ["MoleculeEntry", "MolfileRecord"],
  },
  rules: {
    Document: ($) => repeat($.Record),

    Record: ($) => choice($.SdfDelimiter, $.SdfDataHeader, $.MolfileRecord, $.MoleculeEntry),

    MoleculeEntry: ($) => field("smiles", choice($.SmilesPattern, $.Identifier, $.QuotedString)),

    MolfileRecord: () => semanticToken("macro", /M[ \t]+(END|CHG|ISO|RAD|RGP|V30)[^\r\n]*/),
    SdfDataHeader: () => semanticToken("property", />[ \t]*<[^>\r\n]+>[^\r\n]*/),
    SdfDelimiter: () => semanticToken("keyword", /\$\$\$\$/),
    QuotedString: () => semanticToken("string", /"[^"\r\n]*"|'[^'\r\n]*'/),

    SmilesPattern: () => semanticToken("type", /[A-Za-z0-9@+\-[\]()/\\#=.:%*,~&!;]+/),

    CommentLine: () => semanticToken("comment", /(#|\/\/)[^\r\n]*/),
    Identifier: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_\-.]*/),
  },
});
