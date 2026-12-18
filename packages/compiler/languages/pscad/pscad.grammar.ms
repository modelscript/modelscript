// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative PSCAD (.psc, .tli, CSMF) Language Specification for ModelScript DSL / GLR.
// Compiled via `msx build-lang languages/pscad/pscad.grammar.ms` -> TBLB+LEXT WASM.
import { language } from "../../dsl/language";

language pscad {
  lexer {
    caseInsensitive = 1;
    lineComment = "#";
    blockComment("<!--", "-->");
  }

  formats {
    pscx = pscx_file;
    psc = psc_file;
    csmf = csmf_file;
  }

  rules {
    program = seq(repeat(pscad_item), eof);

    xml_name = choice(ident, section_kw, comp_kw, "CONNECT", "LET", "WHEN", "true", "false");
    pscx_file = seq(xmlRules(xml_name), eof);
    psc_file = seq(repeat(pscad_item), eof);
    csmf_file = seq(repeat(choice(csmf_stmt, kv_prop)), eof);

    section_kw = choice(
      "DATA", "SCHEMATIC", "DEFINITIONS", "USER", "WIRE", "BUS",
      "TLINE", "CABLE", "CSMF", "SIGNAL", "PORT", "PARAM"
    );

    comp_kw = choice("COMPONENT", "SOURCE", "BRANCH", "BREAKER", "TRANSFORMER", "INVERTER");

    section_block = seq(
      semanticToken("keyword", section_kw),
      optional(field("name", choice(ident, str_lit))),
      "{",
      repeat(pscad_item),
      "}"
    );

    bracket_section = seq(
      "[",
      field("header", choice(section_kw, ident)),
      optional(field("name", choice(ident, str_lit))),
      "]"
    );

    kv_prop = seq(field("key", ident), "=", field("value", expr), optional(";"));

    arg_list = seq(expr, repeat(seq(",", expr)));

    comp_decl = seq(
      semanticToken("keyword", comp_kw),
      field("name", choice(ident, str_lit)),
      "(",
      optional(arg_list),
      ")",
      optional(choice(";", seq("{", repeat(kv_prop), "}")))
    );

    wire_decl = seq(
      semanticToken("keyword", "CONNECT"),
      field("from", ident),
      "->",
      field("to", ident),
      optional(";")
    );

    csmf_stmt = choice(
      seq(semanticToken("keyword", "LET"), field("name", ident), "=", expr, optional(";")),
      seq(semanticToken("keyword", "WHEN"), "(", expr, ")", "{", repeat(kv_prop), "}")
    );

    pscad_item = choice(
      section_block,
      bracket_section,
      comp_decl,
      wire_decl,
      csmf_stmt,
      kv_prop
    );

    // Expressions for CSMF control logic & electrical parameter formulas
    primary_expr = choice(
      int_lit,
      float_lit,
      str_lit,
      "true",
      "false",
      seq(ident, optional(seq("(", optional(arg_list), ")"))),
      seq("(", expr, ")"),
      seq("[", optional(arg_list), "]")
    );

    unary_expr = choice(
      seq(choice("-", "+", "!"), unary_expr),
      primary_expr
    );

    pow_expr = prec(5, seq(unary_expr, repeat(seq("^", unary_expr))));
    mul_expr = prec(4, seq(pow_expr, repeat(seq(choice("*", "/", "%"), pow_expr))));
    add_expr = prec(3, seq(mul_expr, repeat(seq(choice("+", "-"), mul_expr))));
    rel_expr = prec(2, seq(add_expr, repeat(seq(choice("<", "<=", ">", ">=", "==", "!="), add_expr))));
    expr = rel_expr;
  }
}

export function main(): i32 {
  return 0;
}
