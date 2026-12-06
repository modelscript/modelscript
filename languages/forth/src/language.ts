// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq } from "@modelscript/dsl";
import { ForthErrorCode } from "./errors.js";
import { forthIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for Chuck Moore's Forth (1970).
 */
export const forthLanguage = language({
  name: "forth",
  fileExtensions: [".fth", ".4th", ".forth", ".fs"],
  maturity: "experimental",
  indexing: forthIndexing,
  lsp: {
    fileExtensions: [".fth", ".4th", ".forth", ".fs"],
  },
  errorCodes: ForthErrorCode,

  extras: () => [/\s+/, semanticToken("comment", /\\[^\r\n]*/), semanticToken("comment", /\([^)]*\)/)],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["WordDefinition"]!,
          $["VariableDecl"]!,
          $["TwoVariableDecl"]!,
          $["ConstantDecl"]!,
          $["IfBlock"]!,
          $["DoLoop"]!,
          $["StackOp"]!,
          $["NumberLiteral"]!,
          $["StringLiteral"]!,
          $["WordRef"]!,
        ),
      ),

    WordDefinition: ($) =>
      seq(
        semanticToken("keyword", ":"),
        field("name", semanticToken("function", $["WordIdent"]!, ["declaration"])),
        repeat($["BodyItem"]!),
        semanticToken("keyword", ";"),
      ),

    BodyItem: ($) =>
      choice($["IfBlock"]!, $["DoLoop"]!, $["StackOp"]!, $["NumberLiteral"]!, $["StringLiteral"]!, $["WordRef"]!),

    IfBlock: ($) =>
      seq(
        semanticToken("keyword", "IF"),
        repeat($["BodyItem"]!),
        optional(seq(semanticToken("keyword", "ELSE"), repeat($["BodyItem"]!))),
        semanticToken("keyword", "THEN"),
      ),

    DoLoop: ($) =>
      seq(semanticToken("keyword", "DO"), repeat($["BodyItem"]!), semanticToken("keyword", choice("LOOP", "+LOOP"))),

    VariableDecl: ($) =>
      seq(
        semanticToken("keyword", "VARIABLE"),
        field("name", semanticToken("variable", $["WordIdent"]!, ["declaration"])),
      ),

    TwoVariableDecl: ($) =>
      seq(
        semanticToken("keyword", "2VARIABLE"),
        field("name", semanticToken("variable", $["WordIdent"]!, ["declaration"])),
      ),

    ConstantDecl: ($) =>
      seq(
        field("value", $["NumberLiteral"]!),
        semanticToken("keyword", "CONSTANT"),
        field("name", semanticToken("parameter", $["WordIdent"]!, ["declaration"])),
      ),

    WordRef: ($) => field("name", semanticToken("function", $["WordIdent"]!)),

    StackOp: () =>
      semanticToken(
        "operator",
        choice(
          "DUP",
          "SWAP",
          "OVER",
          "DROP",
          "ROT",
          "2DUP",
          "2DROP",
          "2SWAP",
          "+!",
          "@",
          "!",
          "+",
          "-",
          "*",
          "/",
          "MOD",
          "/MOD",
          "MIN",
          "MAX",
          "ABS",
          "NEGATE",
          "=",
          "<",
          ">",
          "<>",
          "0=",
          "0<",
          "AND",
          "OR",
          "XOR",
          "INVERT",
        ),
      ),

    StringLiteral: () => semanticToken("string", /\."\s[^"]*"|S"\s[^"]*"|"(?:[^"\\]|\\.)*"/),
    NumberLiteral: () => semanticToken("number", /-?\d+(?:\.\d+)?/),
    WordIdent: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_.\-?!+*/<>=$]*/),
  },
});

export default forthLanguage;
