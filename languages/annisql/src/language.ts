// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, semanticToken, seq, token } from "@modelscript/dsl";
import { AnnisqlErrorCode } from "./errors.js";

/**
 * ANNIS Query Language (AQL) DSL definition (`.aql`, `.annis`),
 * compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.
 */
export const annisqlLanguage = language({
  name: "annisql",
  displayName: "ANNIS Query Language (AQL)",
  fileExtensions: [".aql", ".annis"],
  maturity: "experimental",
  errorCodes: AnnisqlErrorCode,
  lsp: {
    fileExtensions: [".aql", ".annis"],
    folding: ["Query", "EdgeAttrList"],
    outline: ["Query", "NodeExpr", "RelationConstraint"],
  },

  extras: ($) => [/[ \t\r\n]+/, $.Comment],

  rules: {
    Document: ($) => optional($["StatementList"]!),

    StatementList: ($) => choice($["Query"]!, seq($["Query"]!, ";", optional($["StatementList"]!))),

    Query: ($) => seq($["Clause"]!, repeat(seq(semanticToken("operator", "&"), $["Clause"]!))),

    Clause: ($) => choice($["RelationConstraint"]!, $["NodeExpr"]!),

    NodeExpr: ($) => seq($["NodeAtom"]!, repeat(seq(",", $["NodeAtom"]!))),

    NodeAtom: ($) => choice($["AttrConstraint"]!, $["BareNode"]!),

    BareNode: ($) => $["Identifier"]!,

    AttrConstraint: ($) =>
      seq(
        semanticToken("property", field("attr", $["Identifier"]!)),
        semanticToken("operator", field("op", choice("=", "!="))),
        field("value", choice($["StringLiteral"]!, $["RegexLiteral"]!)),
      ),

    RelationConstraint: ($) =>
      seq(field("left", $["NodeRef"]!), field("op", $["RelationOp"]!), field("right", $["NodeRef"]!)),

    RelationOp: ($) => choice($["PrecedenceOp"]!, $["DominanceOp"]!, $["PointingOp"]!, $["SpanAlignOp"]!),

    SpanAlignOp: () => semanticToken("operator", /_(?:=|o|i|l|r)_/),

    PrecedenceOp: () => semanticToken("operator", token(choice(/\.\*/, /\.[0-9]+(?:,[0-9]+)?/, "."))),

    DominanceOp: () =>
      semanticToken("operator", token(choice(/>\*/, />[0-9]+(?:,[0-9]+)?/, />[A-Za-z_][A-Za-z0-9_-]*/, ">"))),

    PointingOp: ($) =>
      seq(
        semanticToken("operator", "->"),
        semanticToken("type", field("relType", $["Identifier"]!)),
        optional(seq("[", optional(field("attrs", $["EdgeAttrList"]!)), "]")),
      ),

    EdgeAttrList: ($) => seq($["AttrConstraint"]!, repeat(seq(",", $["AttrConstraint"]!))),

    NodeRef: () => semanticToken("variable", /#[0-9]+/),

    RegexLiteral: () => semanticToken("regexp", /\/(?:[^/\\\r\n]|\\.)+\//),

    StringLiteral: () => semanticToken("string", /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/),

    Identifier: () => semanticToken("variable", /[A-Za-z][A-Za-z0-9_.:-]*/),

    Comment: () => semanticToken("comment", token(choice(/\/\/[^\r\n]*/, /--[^\r\n]*/))),
  },
});

export default annisqlLanguage;
