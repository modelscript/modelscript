// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative PSS/E (.con, .dyr, .raw, .seq) Language Specification for ModelScript DSL / GLR.
// Compiled via `msx build-lang languages/psse/psse.grammar.ms` -> TBLB+LEXT WASM.
import { language } from "../../dsl/language";

language psse {
  lexer {
    caseInsensitive = 1;
    defaultComments = 1;
  }

  formats {
    raw = raw_file;
    rawx = rawx_file;
    dyr = dyr_file;
    con = con_file;
    seq = seq_file;
  }

  rules {
    program = seq(repeat(psse_item), eof);

    rawx_file = seq(jsonRules(), eof);
    con_file = seq(repeat(contingency_block), eof);
    dyr_file = seq(repeat(dyr_record), eof);
    raw_file = seq(repeat(psse_item), eof);
    seq_file = seq(repeat(psse_item), eof);

    signed_num = choice(
      int_lit,
      float_lit,
      seq("-", choice(int_lit, float_lit)),
      seq("+", choice(int_lit, float_lit))
    );

    dyr_model_kw = choice(
      "GENROU", "GENSAL", "GENCLS",
      "ESST1A", "IEEET1", "EXST1", "SEXS",
      "TGOV1", "HYGOV", "IEESGO",
      "PSS2A", "IEEEST",
      "REGCA1", "REECA1", "REPCA1"
    );

    con_kw = choice(
      "CONTINGENCY", "END", "REMOVE", "TRIP", "OPEN",
      "BRANCH", "LINE", "FROM", "TO", "BUS", "CKT",
      "UNIT", "GENERATOR", "ID", "AT", "DISCONNECT",
      "CHANGE", "LOAD", "BY"
    );

    quoted_name = choice(
      str_lit,
      seq("'", repeat(choice(ident, int_lit, float_lit, dyr_model_kw, con_kw, "-", ".", "/")), "'")
    );

    name_or_id = choice(quoted_name, ident, int_lit);

    // .con Contingency blocks & subsystem actions
    con_action = choice(
      seq(
        choice(semanticToken("keyword", "REMOVE"), semanticToken("keyword", "TRIP"), semanticToken("keyword", "OPEN")),
        choice("BRANCH", "LINE"),
        "FROM", "BUS", field("from_bus", int_lit),
        "TO", "BUS", field("to_bus", int_lit),
        optional(seq("CKT", name_or_id))
      ),
      seq(
        choice(semanticToken("keyword", "REMOVE"), semanticToken("keyword", "TRIP")),
        choice("UNIT", "GENERATOR"),
        optional(seq("BUS", field("bus", int_lit))),
        optional(seq(choice("ID", "FROM", "AT"), name_or_id)),
        optional(seq("BUS", int_lit))
      ),
      seq(semanticToken("keyword", "DISCONNECT"), "BUS", field("bus", int_lit)),
      seq(semanticToken("keyword", "CHANGE"), "LOAD", optional("AT"), "BUS", field("bus", int_lit), optional("BY"), signed_num)
    );

    contingency_block = seq(
      semanticToken("keyword", "CONTINGENCY"),
      field("name", name_or_id),
      optional(quoted_name),
      repeat(con_action),
      semanticToken("keyword", "END")
    );

    // .dyr Dynamic equipment records (terminated by `/`)
    record_val = choice(signed_num, quoted_name, ident);
    dyr_record = seq(
      field("bus", int_lit),
      field("model", choice(quoted_name, dyr_model_kw)),
      repeat(record_val),
      "/"
    );

    comment_tok = choice(ident, con_kw, dyr_model_kw, "-", ".", ",", "(", ")", "+", "&", "/");

    // .raw / .seq section sentinels (`0 / END ...`) and comma-delimited data rows
    section_sentinel = seq("0", "/", repeat(comment_tok));
    end_marker = "Q";

    data_row = seq(
      record_val,
      repeat(seq(",", record_val)),
      optional(seq("/", repeat(comment_tok)))
    );

    psse_item = choice(
      contingency_block,
      section_sentinel,
      dyr_record,
      data_row,
      end_marker
    );
  }
}

export function main(): i32 {
  return 0;
}
