// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative textual MIR (`ir(mir)`) Language Specification.
// Covers 100% of syntax emitted by `ir/mir-print.ms` and accepted by `ir/mir-parse.ms`,
// including Wave 3C vector types (`f32x8`, `f64x4`, `i32x8`, `i8x16`, `i16x8`, `i64x2`, `u32x4`),
// regions, blocks, terminators, metadata annotations (`m`, `vm`, `um`, `pmeta`),
// globals, structs, calling conventions, workgroup sizes, imports, and SHA-256 hashes.
import { language } from "./language";

language mir {
  rules {
    mir_module = seq(
      "ir", "(", "mir", ")", "module", "{",
      repeat(mod_item),
      "}",
      eof
    );

    mod_item = choice(
      data_decl,
      type_decl,
      struct_decl,
      global_decl,
      str_decl,
      cert_decl,
      loc_decl,
      fn_decl
    );

    // Identifiers that collide with MIR section/field keywords may appear as
    // opcode prefixes, region kinds, or type kind names (e.g. `const.int`,
    // `str.addr`, `fn.addr`, `field.addr`, `global.load`, `dialect.op`, `void`, `struct`).
    word = choice(
      ident,
      "void",
      "struct",
      "fn",
      "dialect",
      "const",
      "str",
      "field",
      "global"
    );
    dotted_ident = seq(word, optional(seq(".", word)));

    // Scalar integer (decimal, negative decimal, or 0x... hex / negative hex).
    // `DslLexer` lexes 0x... up to 64-bit hex literals as a single `int_lit` token.
    i32_val = choice(int_lit, seq("-", int_lit));
    i64_val = choice(int_lit, seq("-", int_lit));

    type_ref = seq("%", ident, optional(seq("-", int_lit)));
    val_ref = seq("%", ident, optional(seq("-", int_lit)));
    block_ref = seq(ident, optional(seq("-", int_lit)));

    i32_list = seq(i32_val, repeat(seq(",", i32_val)));
    type_ref_list = seq(type_ref, repeat(seq(",", type_ref)));
    val_ref_list = seq(val_ref, repeat(seq(",", val_ref)));
    arg_list = seq("(", optional(field("args", val_ref_list)), ")");

    // Top-level module declarations
    data_decl = seq(
      "data",
      field("len", i32_val),
      ";"
    );

    type_decl = seq(
      "type",
      field("id", type_ref),
      "=",
      field("kind_name", dotted_ident),
      field("kind", i32_val),
      field("bits", i32_val),
      field("elem", i32_val),
      field("lor", i32_val),
      field("space", i32_val),
      field("extra_start", i32_val),
      "[",
      optional(field("extras", i32_list)),
      "]",
      ";"
    );

    struct_field_decl = seq(
      "field",
      "@",
      field("name", str_lit),
      "ty", "=", field("ty", type_ref),
      "off", "=", field("off", i32_val),
      "size", "=", field("size", i32_val),
      ";"
    );

    struct_header = seq(
      "struct",
      "@",
      field("name", str_lit),
      "size", "=", field("size", i32_val),
      "align", "=", field("align", i32_val),
      "repr", "=", field("repr", i32_val),
      "value", "=", field("value", i32_val),
      optional(seq("managed", "=", field("managed", i32_val)))
    );

    struct_decl = seq(
      field("header", struct_header),
      "{",
      repeat(field("fields", struct_field_decl)),
      "}"
    );

    global_decl = seq(
      "global",
      "@",
      field("name", str_lit),
      "ty", "=", field("ty", type_ref),
      "init", "=", field("init", i32_val),
      "bits", "=", field("bits", i64_val),
      "space", "=", field("space", i32_val),
      "link", "=", field("link", i32_val),
      "const", "=", field("is_const", i32_val),
      ";"
    );

    str_decl = seq(
      "str",
      "#",
      field("id", i32_val),
      optional(seq("off", "=", field("off", i32_val))),
      field("value", str_lit),
      ";"
    );

    cert_decl = seq(
      "cert",
      "#",
      field("id", i32_val),
      "kind", "=", field("kind", i32_val),
      "valid", "=", field("valid", i32_val),
      "loc", "=", "#", field("loc", i32_val),
      ";"
    );

    loc_decl = seq(
      "loc",
      "#",
      field("id", i32_val),
      "file", "=", field("file", i32_val),
      "line", "=", field("line", i32_val),
      "col", "=", field("col", i32_val),
      "inlined", "=", field("inlined", i32_val),
      ";"
    );

    // Function declarations
    fn_wg = seq(
      "wg", "=",
      field("x", i32_val), ",",
      field("y", i32_val), ",",
      field("z", i32_val)
    );

    fn_import = seq(
      "impmod", "=", field("impmod", str_lit),
      "impsym", "=", field("impsym", str_lit)
    );

    fn_sig_attrs = seq(
      "sig", "=", field("sig", type_ref),
      "ret", "=", field("ret", type_ref),
      "link", "=", field("link", i32_val),
      "cc", "=", field("cc", i32_val),
      "eff", "=", field("eff", i32_val)
    );

    fn_layout_attrs = seq(
      "root", "=", field("root", i32_val),
      "pstart", "=", field("pstart", i32_val),
      "params", "=", "[", optional(field("params", type_ref_list)), "]",
      "sha256", "=", field("sha256", str_lit)
    );

    fn_decl = seq(
      "fn",
      "@",
      field("name", str_lit),
      field("sig_attrs", fn_sig_attrs),
      field("layout_attrs", fn_layout_attrs),
      optional(field("wg", fn_wg)),
      optional(field("imp", fn_import)),
      "{",
      repeat(field("regions", region_decl)),
      repeat(field("blocks", bb_decl)),
      "}"
    );

    region_decl = seq(
      "region",
      "#",
      field("id", i32_val),
      field("kind_name", dotted_ident),
      "kind", "=", field("kind", i32_val),
      "parent", "=", field("parent", i32_val),
      "eff", "=", field("eff", i32_val),
      "unif", "=", field("unif", i32_val),
      "meta", "=", field("meta", i32_val),
      "dialect", "=", field("dialect", i32_val),
      ";"
    );

    bb_param = seq(field("val", val_ref), ":", field("ty", type_ref));
    bb_param_list = seq(bb_param, repeat(seq(",", bb_param)));

    bb_decl = seq(
      field("id", block_ref),
      "region", "=", field("region", i32_val),
      "(", optional(field("params", bb_param_list)), ")",
      "{",
      repeat(field("items", bb_item)),
      "}"
    );

    bb_item = choice(
      jmp_stmt,
      br_stmt,
      switch_stmt,
      ret_stmt,
      yield_stmt,
      unreachable_stmt,
      none_stmt,
      pmeta_stmt,
      inst_stmt
    );

    jmp_stmt = seq(
      "jmp",
      field("target", block_ref),
      field("args", arg_list),
      ";"
    );

    br_stmt = seq(
      "br",
      field("cond", val_ref),
      ",",
      field("then_blk", block_ref),
      field("then_args", arg_list),
      ",",
      field("else_blk", block_ref),
      field("else_args", arg_list),
      ";"
    );

    switch_case = seq(field("val", i64_val), "=>", field("target", block_ref));
    switch_case_list = seq(switch_case, repeat(seq(",", switch_case)));

    switch_stmt = seq(
      "switch",
      field("cond", val_ref),
      ",",
      field("default_blk", block_ref),
      "[",
      optional(field("cases", switch_case_list)),
      "]",
      ";"
    );

    ret_stmt = seq("ret", optional(field("val", val_ref)), ";");
    yield_stmt = seq("yield", optional(field("val", val_ref)), ";");
    unreachable_stmt = seq("unreachable", ";");
    none_stmt = seq("none", ";");

    pmeta_stmt = seq(
      "pmeta",
      field("val", val_ref),
      "(",
      field("alias_region", i32_val), ",",
      field("addr_space", i32_val), ",",
      field("uniformity", i32_val), ",",
      field("sec_label", i32_val), ",",
      field("flags", i32_val),
      ")",
      ";"
    );

    inst_dst = choice("void", val_ref);

    inst_ann = choice(
      val_meta_ann,
      verify_meta_ann,
      uncert_meta_ann
    );

    val_meta_ann = seq(
      ident, "(",
      field("alias_region", i32_val), ",",
      field("addr_space", i32_val), ",",
      field("uniformity", i32_val), ",",
      field("sec_label", i32_val), ",",
      field("flags", i32_val),
      ")"
    );

    verify_meta_ann = seq(
      "vm", "(",
      field("u0", i32_val), ",",
      field("u1", i32_val), ",",
      field("u2", i32_val), ",",
      field("u3", i32_val), ",",
      field("u4", i32_val), ",",
      field("u5", i32_val),
      ")"
    );

    uncert_meta_ann = seq(
      "um", "(",
      field("dist_kind", i32_val), ",",
      field("lo", i64_val), ",",
      field("hi", i64_val),
      ")"
    );

    inst_stmt = seq(
      field("dst", inst_dst),
      ":",
      field("ty", type_ref),
      "=",
      field("op", dotted_ident),
      "flags", "=", field("flags", i32_val),
      "extra", "=", field("extra", i32_val),
      "imm", "=", field("imm", i64_val),
      "loc", "=", "#", field("loc", i32_val),
      field("args", arg_list),
      repeat(field("anns", inst_ann)),
      ";"
    );
  }

  lexer {
    defaultComments(1);
  }

  conflicts {
    expect_budget(0, 0);
  }
}

export function main(): i32 {
  return 0;
}
