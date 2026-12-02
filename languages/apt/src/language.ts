// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, prec, repeat, semanticToken, seq } from "@modelscript/dsl";
import { registerBuiltInAptLibrarySync } from "./catalog/library-package-adapter.js";
import { AptErrorCode } from "./errors.js";
import { aptIndexing } from "./indexing.js";

function ci(word: string): RegExp {
  return new RegExp(
    word
      .split("")
      .map((c) => (/[a-zA-Z]/.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))
      .join(""),
  );
}

/**
 * Formal `@modelscript/dsl` language specification for APT
 * (Automatically Programmed Tools, MIT 1957–1960s / ISO 4342).
 *
 * Compiles to a native WebAssembly GLR parser (`dist/parser.wasm`) supporting
 * `PARTNO`, postprocessor directives (`MACHIN`, `UNITS`, `INTOL`, `OUTTOL`,
 * `CUTTER`, `SPINDL`, `FEDRAT`, `COOLNT`, `RAPID`, `FINI`), canonical geometry
 * definitions (`POINT`, `LINE`, `CIRCLE`, `PLANE`, `PATERN`), continuous-path
 * and point-to-point motion statements (`FROM`, `GOTO`, `GODLTA`, `GO`,
 * `GOLFT`, `GORGT`, `GOFWD`, `GOBACK`, `GOUP`, `GODOWN`), `$` line continuations,
 * and `$$` comments.
 */
export const aptLanguage = language({
  name: "apt",
  fileExtensions: [".apt", ".aptsource", ".cls"],
  maturity: "beta",
  indexing: aptIndexing,
  lsp: {
    fileExtensions: [".apt", ".aptsource", ".cls"],
  },
  errorCodes: AptErrorCode,
  extras: ($) => [/[ \t\r\n]+/, $["Comment"]!, $["Continuation"]!],

  rules: {
    Program: ($) =>
      repeat(
        choice(
          $["PartnoStmt"]!,
          $["GeometryDef"]!,
          $["ScalarAssign"]!,
          $["PrefixedCommandStmt"]!,
          $["CommandStmt"]!,
          $["BareKeyword"]!,
        ),
      ),

    GeometryDef: ($) =>
      seq(
        field("label", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("kind", $["GeometryKind"]!),
        semanticToken("operator", "/"),
        $["ArgList"]!,
      ),

    ScalarAssign: ($) =>
      seq(
        field("label", semanticToken("variable", $["Identifier"]!, ["declaration"])),
        semanticToken("operator", "="),
        $["Expr"]!,
      ),

    PrefixedCommandStmt: ($) =>
      seq(
        $["MotionPrefix"]!,
        ",",
        repeat(seq($["MotionPrefix"]!, ",")),
        field("keyword", $["CommandKeyword"]!),
        semanticToken("operator", "/"),
        $["ArgList"]!,
      ),

    CommandStmt: ($) => seq(field("keyword", $["CommandKeyword"]!), semanticToken("operator", "/"), $["ArgList"]!),

    MotionPrefix: () =>
      semanticToken("keyword", choice(ci("RAPID"), ci("TLLFT"), ci("TLRGT"), ci("TLON"), ci("AUTOPS"), ci("NOPS"))),

    ArgList: ($) => seq($["Arg"]!, repeat(seq(",", $["Arg"]!))),

    Arg: ($) => choice($["NestedExpr"]!, $["Expr"]!, $["ModifierKeyword"]!, $["GeometryKind"]!),

    NestedExpr: ($) => seq("(", $["GeometryKind"]!, semanticToken("operator", "/"), $["ArgList"]!, ")"),

    Expr: ($) =>
      choice(
        $["NumberLiteral"]!,
        $["Identifier"]!,
        seq("(", $["Expr"]!, ")"),
        prec.left(1, seq($["Expr"]!, semanticToken("operator", choice("+", "-")), $["Expr"]!)),
        prec.left(2, seq($["Expr"]!, semanticToken("operator", choice("*", "/")), $["Expr"]!)),
        prec.right(3, seq($["Expr"]!, semanticToken("operator", "**"), $["Expr"]!)),
        prec.right(4, seq(semanticToken("operator", choice("+", "-")), $["Expr"]!)),
      ),

    GeometryKind: () =>
      semanticToken("type", choice(ci("POINT"), ci("LINE"), ci("CIRCLE"), ci("PLANE"), ci("PATERN"), ci("MATRIX"))),

    CommandKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          ci("MACHIN"),
          ci("UNITS"),
          ci("INTOL"),
          ci("OUTTOL"),
          ci("CUTTER"),
          ci("SPINDL"),
          ci("FEDRAT"),
          ci("COOLNT"),
          ci("CLPRNT"),
          ci("PRINT"),
          ci("TRACUT"),
          ci("INDEX"),
          ci("CLRSRF"),
          ci("COPY"),
          ci("FROM"),
          ci("GOTO"),
          ci("GODLTA"),
          ci("GO"),
          ci("GOLFT"),
          ci("GORGT"),
          ci("GOFWD"),
          ci("GOBACK"),
          ci("GOUP"),
          ci("GODOWN"),
        ),
      ),

    BareKeyword: () =>
      semanticToken(
        "keyword",
        choice(ci("RAPID"), ci("FINI"), ci("CLPRNT"), ci("PRINT"), ci("TLLFT"), ci("TLRGT"), ci("TLON")),
      ),

    ModifierKeyword: () =>
      semanticToken(
        "enumMember",
        choice(
          ci("TO"),
          ci("ON"),
          ci("PAST"),
          ci("TANTO"),
          ci("CENTER"),
          ci("RADIUS"),
          ci("INTOF"),
          ci("ATANGL"),
          ci("PARLEL"),
          ci("PERPTO"),
          ci("XLARGE"),
          ci("XSMALL"),
          ci("YLARGE"),
          ci("YSMALL"),
          ci("LARGE"),
          ci("SMALL"),
          ci("LEFT"),
          ci("RIGHT"),
          ci("LINEAR"),
          ci("ARC"),
          ci("CLW"),
          ci("CCLW"),
          ci("OFF"),
          ci("FLOOD"),
          ci("MIST"),
          ci("INCHES"),
          ci("MM"),
          ci("XAXIS"),
          ci("YAXIS"),
          ci("ZAXIS"),
          ci("XYROT"),
          ci("YZROT"),
          ci("ZXROT"),
          ci("TRANSL"),
          ci("SCALE"),
          ci("MIRROR"),
          ci("XYPLAN"),
          ci("YZPLAN"),
          ci("ZXPLAN"),
          ci("NOMORE"),
          ci("NOW"),
          ci("SAME"),
          ci("MODIFY"),
        ),
      ),

    PartnoStmt: () => semanticToken("macro", /[Pp][Aa][Rr][Tt][Nn][Oo][^\r\n]*/),
    Comment: () => semanticToken("comment", /\$\$[^\r\n]*/),
    Continuation: () => semanticToken("operator", "$"),
    NumberLiteral: () => semanticToken("number", /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
  },
});

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInAptLibrarySync();
