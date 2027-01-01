// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative ModelScript Language Specification written in ModelScript DSL style
// Mirrors @modelscript/dsl (`seq`, `choice`, `repeat`, `repeat1`, `optional`, `field`, `prec`, `semanticToken`, `token`).
// Compiled via `language.compileAndParse` (`dsl/language.ms`) directly from reified linear-memory SymNodes,
// keeping `src/` strictly within the Stage-0 AssemblyScript bootstrap subset.
import { language } from "./language";

language modelscript {
  rules {
    program = seq(repeat(top_decl), eof);

    // Top-level declarations
    top_decl = seq(
      repeat(annotation),
      choice(
        import_decl,
        reexport_decl,
        meta_decl,
        newtype_decl,
        type_alias_decl,
        enum_decl,
        comptime_if_stmt,
        struct_decl,
        union_decl,
        class_decl,
        interface_decl,
        extend_decl,
        mmio_decl,
        macro_fn_decl,
        fn_decl,
        test_decl,
        global_let,
        prefix_decl,
        entity_decl,
        if_stmt,
        while_stmt,
        for_stmt,
        switch_stmt,
        sync_stmt,
        unsafe_stmt,
        return_stmt,
        throw_stmt,
        seq(stmt_expr, ";")
      )
    );

    type_bound = seq(type_ref, repeat(seq("+", type_ref)));
    type_param = choice(
      seq("...", field("name", ident)),
      seq(semanticToken("keyword", "const"), field("name", ident), ":", field("type", type_ref)),
      field("value", int_lit),
      seq(field("name", ident), optional(seq(":", field("bound", type_bound))))
    );
    type_params = seq("<", type_param, repeat(seq(",", type_param)), ">");
    where_pred = seq(field("name", ident), ":", field("bound", type_bound));
    where_clause = seq(semanticToken("keyword", "where"), where_pred, repeat(seq(",", where_pred)), optional(","));

    modifiers = repeat1(choice(
      semanticToken("keyword", "export"),
      semanticToken("keyword", "declare"),
      semanticToken("keyword", "static"),
      semanticToken("keyword", "public"),
      semanticToken("keyword", "private"),
      semanticToken("keyword", "protected"),
      semanticToken("keyword", "override"),
      semanticToken("keyword", "readonly"),
      semanticToken("keyword", "abstract")
    ));

    import_scoped_path = seq(field("scope", ident), ":", field("pkg", choice(str_lit, ident)));

    reexport_spec = seq(field("name", ident), optional(seq(semanticToken("keyword", "as"), field("alias", ident))));
    reexport_list = seq(reexport_spec, repeat(seq(",", reexport_spec)), optional(","));
    reexport_decl = seq(
      semanticToken("keyword", "export"),
      choice("*", seq("{", optional(field("items", reexport_list)), "}")),
      semanticToken("keyword", "from"),
      field("path", choice(str_lit, import_scoped_path, ident)),
      ";"
    );

    type_alias_decl = seq(
      optional(field("modifiers", modifiers)),
      semanticToken("keyword", "type"),
      field("name", ident),
      optional(field("type_params", type_params)),
      "=",
      field("target", type_ref),
      optional(seq(semanticToken("keyword", "where"), field("predicate", expr))),
      ";"
    );

    newtype_decl = seq(
      optional(field("modifiers", modifiers)),
      "newtype",
      field("name", ident),
      "=",
      field("base", type_ref),
      ";"
    );

    enum_variant_field = choice(
      seq(field("name", ident), ":", field("type", type_ref)),
      field("type", type_ref)
    );

    enum_variant = seq(
      field("name", ident),
      optional(choice(
        seq("=", field("value", expr)),
        seq("(", optional(seq(enum_variant_field, repeat(seq(",", enum_variant_field)), optional(","))), ")")
      ))
    );

    enum_decl = seq(
      optional(field("modifiers", modifiers)),
      "enum",
      field("name", ident),
      optional(field("type_params", type_params)),
      "{",
      optional(seq(enum_variant, repeat(seq(",", enum_variant)), optional(","))),
      "}"
    );

    annotation = prec(1, seq(
      "@",
      field("name", ident),
      optional(seq("(", optional(field("args", arg_list)), ")"))
    ));

    import_spec = seq(
      field("name", ident),
      optional(seq(semanticToken("keyword", "as"), field("alias", ident)))
    );

    import_list = seq(
      import_spec,
      repeat(seq(",", import_spec)),
      optional(",")
    );

    import_decl = seq(
      semanticToken("keyword", "import"),
      choice(
        seq(
          choice(
            seq("*", semanticToken("keyword", "as"), field("alias", ident)),
            seq("{", optional(field("items", import_list)), "}")
          ),
          semanticToken("keyword", "from"),
          field("path", choice(str_lit, import_scoped_path, ident))
        ),
        seq(
          field("path", choice(import_scoped_path, ident)),
          optional(seq(semanticToken("keyword", "as"), field("alias", ident)))
        ),
        field("path", str_lit)
      ),
      ";"
    );

    meta_decl = seq(
      optional(field("modifiers", modifiers)),
      semanticToken("keyword", "meta"),
      field("name", ident),
      optional(seq(":", field("base", type_ref))),
      field("body", record_body)
    );

    entity_decl = seq(
      optional(field("modifiers", modifiers)),
      choice(semanticToken("keyword", "entity"), field("metaclass", ident)),
      field("name", ident),
      optional(seq(":", field("base", type_ref))),
      field("body", record_body)
    );

    struct_decl = seq(
      optional(field("modifiers", modifiers)),
      semanticToken("keyword", "struct"),
      field("name", ident),
      optional(field("type_params", type_params)),
      optional(seq(semanticToken("keyword", "implements"), field("implements", type_list))),
      optional(field("where", where_clause)),
      "{",
      repeat(choice(method_decl, require_stmt, field_decl)),
      "}"
    );

    union_decl = seq(
      optional(field("modifiers", modifiers)),
      contextual("union"),
      field("name", ident),
      "{",
      repeat(choice(method_decl, field_decl)),
      "}"
    );

    class_decl = seq(
      optional(field("modifiers", modifiers)),
      semanticToken("keyword", "class"),
      field("name", ident),
      optional(field("type_params", type_params)),
      optional(seq(semanticToken("keyword", "extends"), field("base", type_ref))),
      optional(seq(semanticToken("keyword", "implements"), field("implements", type_list))),
      optional(field("where", where_clause)),
      "{",
      repeat(choice(method_decl, require_stmt, field_decl)),
      "}"
    );

    interface_decl = choice(
      seq(
        optional(field("modifiers", modifiers)),
        semanticToken("keyword", "interface"),
        field("name", ident),
        optional(field("type_params", type_params)),
        "(",
        optional(field("params", param_list)),
        ")",
        optional(seq(":", field("return_type", type_ref))),
        optional(field("throws", throws_clause)),
        optional(seq(semanticToken("keyword", "extends"), field("extends", type_list))),
        repeat(sig_contract_clause),
        ";"
      ),
      seq(
        optional(field("modifiers", modifiers)),
        semanticToken("keyword", "interface"),
        field("name", ident),
        optional(field("type_params", type_params)),
        optional(seq(semanticToken("keyword", "extends"), field("extends", type_list))),
        "{",
        repeat(choice(method_decl, require_stmt)),
        "}"
      )
    );

    extend_decl = seq(
      optional(field("modifiers", modifiers)),
      semanticToken("keyword", "extend"),
      optional(field("type_params", type_params)),
      field("target", type_ref),
      optional(seq(semanticToken("keyword", "implements"), field("implements", type_list))),
      optional(field("where", where_clause)),
      "{",
      repeat(method_decl),
      "}"
    );

    mmio_field_decl = seq(
      field("name", ident),
      ":",
      field("type", ident),
      "[",
      field("lo", int_lit),
      optional(seq("..", field("hi", int_lit))),
      "]",
      ";"
    );

    mmio_access = choice(
      contextual("rw"),
      contextual("ro"),
      contextual("wo")
    );

    mmio_reg_decl = seq(
      contextual("reg"),
      field("name", ident),
      ":",
      field("type", type_ref),
      "@",
      field("offset", int_lit),
      optional(field("access", mmio_access)),
      choice(seq("{", repeat(mmio_field_decl), "}"), ";")
    );

    mmio_decl = seq(
      optional(field("modifiers", modifiers)),
      contextual("mmio"),
      field("name", ident),
      optional(seq("@", field("base", int_lit))),
      "{",
      repeat(mmio_reg_decl),
      "}"
    );

    macro_fn_decl = seq(
      semanticToken("keyword", "macro"),
      semanticToken("keyword", "function"),
      field("name", ident),
      "(",
      optional(field("params", param_list)),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      field("body", block)
    );

    throws_clause = choice(
      seq(semanticToken("keyword", "throws"), field("error_type", type_ref)),
      contextual("rethrows")
    );

    contract_block = seq(
      "{",
      repeat(choice(if_stmt, for_stmt, let_stmt, seq(expr, ";"))),
      "}"
    );

    sig_contract_clause = choice(
      seq("require", field("body", contract_block)),
      seq(contextual("ensure"), field("body", contract_block))
    );

    require_stmt = seq(
      "require",
      choice(field("body", contract_block), seq(field("expr", expr), ";"))
    );

    ensure_stmt = seq(
      contextual("ensure"),
      choice(field("body", contract_block), seq(field("expr", expr), ";"))
    );

    invariant_stmt = seq(
      contextual("invariant"),
      choice(field("body", contract_block), seq(field("expr", expr), ";"))
    );

    decreases_stmt = seq(
      contextual("decreases"),
      field("expr", expr),
      ";"
    );

    fn_decl = seq(
      optional(field("modifiers", modifiers)),
      optional(contextual("unsafe")),
      optional(contextual("async")),
      semanticToken("keyword", "function"),
      optional("*"),
      field("name", ident),
      optional(field("type_params", type_params)),
      "(",
      optional(field("params", param_list)),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      optional(field("throws", throws_clause)),
      optional(seq(semanticToken("keyword", "implements"), field("implements", type_list))),
      optional(field("where", where_clause)),
      choice(
        field("body", block),
        seq(repeat(sig_contract_clause), ";")
      )
    );

    method_decl = seq(
      repeat(annotation),
      optional(field("modifiers", modifiers)),
      optional(contextual("unsafe")),
      optional(contextual("async")),
      optional(choice(contextual("get"), contextual("set"))),
      field("name", choice(ident, "new", "join", "jump", "process")),
      optional(field("type_params", type_params)),
      "(",
      optional(field("params", param_list)),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      optional(field("throws", throws_clause)),
      optional(field("where", where_clause)),
      choice(
        field("body", block),
        seq(repeat(sig_contract_clause), ";")
      )
    );

    test_decl = seq(
      contextual("test"),
      field("name", str_lit),
      field("body", block)
    );

    global_let = seq(
      optional(field("modifiers", modifiers)),
      choice(semanticToken("keyword", "let"), semanticToken("keyword", "const")),
      field("name", ident),
      optional(seq(":", field("type", type_ref))),
      optional(seq("=", field("value", expr))),
      ";"
    );

    // Members & Types
    record_body = seq("{", repeat(record_member), "}");

    block_decl = seq(field("kw", ident), field("names", ident_list), ";");

    record_member = choice(
      block_decl,
      symbolic_block,
      method_decl,
      prop_decl,
      annotated_prop_decl
    );

    annotated_prop_decl = seq(
      repeat1(annotation),
      choice(
        seq(field("kind", ident), field("name", ident)),
        field("name", ident)
      ),
      ":",
      field("type", type_ref),
      optional(seq("=", field("value", expr))),
      optional(choice(",", ";"))
    );

    when_stmt = seq(
      "when",
      "(",
      field("condition", expr),
      ")",
      field("body", block),
      repeat(seq("elsewhen", "(", expr, ")", block)),
      optional(seq(semanticToken("keyword", "else"), block))
    );

    symbolic_block = choice(
      seq(
        field("name", choice("equation", "require", "process", "rule", "rules", ident)),
        "{",
        repeat(choice(if_stmt, for_stmt, when_stmt, let_stmt, seq(expr, ";"))),
        "}"
      ),
      seq(
        repeat1(annotation),
        field("name", choice("equation", "require", "process", "rule", "rules", ident)),
        "{",
        repeat(choice(if_stmt, for_stmt, when_stmt, let_stmt, seq(expr, ";"))),
        "}"
      )
    );

    prop_typed_init = prec_dynamic(20, seq(":", field("type", type_ref), choice(seq("=", field("value", expr)), field("value", record_lit))));
    prop_decl = seq(
      choice(
        seq(field("kind", ident), field("name", choice(ident, str_lit))),
        field("name", choice(ident, str_lit))
      ),
      choice(
        record_lit,
        prop_typed_init,
        prec(4, seq(":", fn_type)),
        prec(4, seq(":", tuple_type)),
        prec(4, seq(
          ":",
          field("type_name", choice(qname, ident)),
          "<",
          type_arg,
          repeat(seq(",", type_arg)),
          ">"
        )),
        prec(4, seq(":", type_primary, "*")),
        prec(4, seq(":", type_primary, "**")),
        prec(4, seq(":", type_primary, "?")),
        prec(4, seq(":", type_primary, "[", "]")),
        prec(4, seq(":", type_primary, "[", choice(int_lit, ident), "]")),
        seq(":", field("value", expr)),
        seq("=", field("value", expr))
      ),
      optional(choice(",", ";"))
    );

    field_decl = seq(
      repeat(annotation),
      optional(field("modifiers", modifiers)),
      field("name", choice(ident, "meta", "type")),
      choice(
        seq(":", field("type", type_ref), "{", repeat(mmio_field_decl), "}", optional(";")),
        seq(":", field("type", type_ref), optional(seq("=", field("value", expr))), ";"),
        seq("=", field("value", expr), ";")
      )
    );

    param_list = seq(param, repeat(seq(",", param)), optional(","));
    param = choice(
      "...",
      seq("...", field("name", ident), optional(seq(":", field("type", type_ref)))),
      seq(
        repeat(annotation),
        field("name", ident),
        optional(seq(":", field("type", type_ref))),
        optional(seq(semanticToken("keyword", "where"), field("predicate", cond_expr))),
        optional(seq("=", field("default", expr)))
      )
    );
    ident_list = seq(ident, repeat(seq(",", ident)), optional(","));

    qname = seq(field("prefix", ident), "::", field("local", ident));

    prefix_decl = seq(
      contextual("prefix"),
      field("name", ident),
      "=",
      field("value", str_lit),
      ";"
    );

    type_list = seq(type_ref, repeat(seq(",", type_ref)), optional(","));
    fn_type_param = choice(
      seq("...", ident, optional(seq(":", type_ref))),
      seq(ident, ":", type_ref),
      type_ref
    );
    fn_type_params = seq(fn_type_param, repeat(seq(",", fn_type_param)), optional(","));
    fn_type = choice(
      prec(3, seq("(", optional(fn_type_params), ")", "=>", type_primary, semanticToken("keyword", "throws"), field("error_type", type_base))),
      prec(1, seq("(", optional(fn_type_params), ")", "=>", type_ref))
    );
    tuple_type = seq("(", type_ref, ",", optional(type_list), ")");
    unit_exp = seq(optional("-"), int_lit);
    unit_atom = choice(ident, seq("(", unit_type_expr, ")"));
    unit_factor = seq(unit_atom, optional(seq("^", unit_exp)));
    unit_type_expr = choice(
      seq(int_lit, "/", unit_factor, repeat(choice(seq("*", unit_factor), seq("/", unit_factor)))),
      seq(type_primary, "/", unit_factor, repeat(choice(seq("*", unit_factor), seq("/", unit_factor)))),
      seq(type_primary, "^", unit_exp, repeat(choice(seq("*", unit_factor), seq("/", unit_factor)))),
      seq(type_primary, unit_factor, repeat(choice(seq("*", unit_factor), seq("/", unit_factor)))),
      seq("(", unit_type_expr, ")", optional(seq("^", unit_exp)), repeat(choice(seq("*", unit_factor), seq("/", unit_factor))))
    );
    type_arg = choice(
      seq("...", type_ref),
      prec(3, seq(field("name", ident), "(", optional(field("args", arg_list)), ")")),
      type_ref,
      unit_type_expr,
      int_lit
    );
    type_base = choice(prec(1, fn_type), prec(1, tuple_type), seq("(", type_ref, ")"), prec(2, qname), prec(2, ident));
    type_primary = choice(
      prec(3, seq(
        field("name", type_base),
        "<",
        type_arg,
        repeat(seq(",", type_arg)),
        ">"
      )),
      prec(4, seq(semanticToken("keyword", "readonly"), type_primary, "*")),
      prec(3, seq(type_primary, "*")),
      prec(3, seq(type_primary, "**")),
      prec(3, seq(type_primary, "?")),
      prec(3, seq(type_primary, "[", "]")),
      prec(3, seq(type_primary, "[", "...", "]")),
      prec(3, seq(type_primary, "[", choice(int_lit, ident), "]")),
      prec(1, type_base)
    );
    union_member = prec(2, choice("null", type_primary));
    type_ref = choice(union_member, prec(2, seq(type_ref, "|", union_member)));
    cast_ptr_type = prec_dynamic(20, choice(seq(cast_type_primary, "*"), seq(cast_type_primary, "**")));
    cast_type_primary = choice(
      prec(3, seq(
        field("name", type_base),
        "<",
        type_arg,
        repeat(seq(",", type_arg)),
        ">"
      )),
      cast_ptr_type,
      prec(3, seq(cast_type_primary, "?")),
      prec(3, seq(cast_type_primary, "[", "]")),
      prec(1, type_base)
    );
    cast_union_member = choice("null", cast_type_primary);
    cast_type_ref = cast_type_primary;

    // Statements & IR CFG
    block = seq("{", repeat(stmt), "}");

    stmt_expr = assign_expr;

    stmt = choice(
      block,
      let_stmt,
      require_stmt,
      ensure_stmt,
      invariant_stmt,
      decreases_stmt,
      signal_stmt,
      derived_stmt,
      effect_stmt,
      return_stmt,
      yield_stmt,
      throw_stmt,
      try_block_stmt,
      prefix_decl,
      comptime_if_stmt,
      if_stmt,
      do_while_stmt,
      while_stmt,
      for_stmt,
      switch_stmt,
      annotated_switch_stmt,
      sync_stmt,
      unsafe_stmt,
      asm_stmt,
      quote_splice_stmt,
      break_stmt,
      continue_stmt,
      jump_stmt,
      label_stmt,
      ";",
      seq(stmt_expr, ";")
    );

    throw_stmt = seq(semanticToken("keyword", "throw"), field("value", expr), ";");
    try_block_stmt = seq(
      semanticToken("keyword", "try"),
      field("try_body", block),
      choice(
        seq(
          semanticToken("keyword", "catch"),
          optional(seq("(", field("err_var", ident), ")")),
          field("catch_body", block),
          optional(seq(contextual("finally"), field("finally_body", block)))
        ),
        seq(
          contextual("finally"),
          field("finally_body", block)
        )
      )
    );

    comptime_if_stmt = choice(
      prec_right(1, seq(
        semanticToken("keyword", "if"),
        "comptime",
        "(",
        field("condition", expr),
        ")",
        field("then_branch", stmt)
      )),
      prec_right(2, seq(
        semanticToken("keyword", "if"),
        "comptime",
        "(",
        field("condition", expr),
        ")",
        field("then_branch", stmt),
        semanticToken("keyword", "else"),
        field("else_branch", stmt)
      ))
    );

    pattern_field = seq(ident, optional(seq(":", pattern)));
    pattern_array_elem = choice(seq("...", optional(ident)), pattern);
    pattern_atom = choice(
      seq(optional("-"), int_lit, choice("..=", ".."), optional("-"), int_lit),
      seq(optional("-"), float_lit),
      seq(optional("-"), int_lit),
      str_lit,
      "true",
      "false",
      seq("(", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), ")"),
      seq("[", optional(seq(pattern_array_elem, repeat(seq(",", pattern_array_elem)), optional(","))), "]"),
      seq(ident, "@", pattern_atom),
      seq(
        choice(qname, seq(ident, ".", ident), ident),
        optional(choice(
          seq("(", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), ")"),
          seq("{", optional(seq(pattern_field, repeat(seq(",", pattern_field)), optional(","))), "}")
        ))
      )
    );
    pattern = seq(pattern_atom, repeat(seq("|", pattern_atom)));

    match_arm = seq(
      field("pattern", pattern),
      optional(seq(semanticToken("keyword", "if"), field("guard", bin_expr))),
      "=>",
      field("body", choice(block, return_stmt, seq(expr, optional(";")))),
      optional(",")
    );

    sync_stmt = seq(
      contextual("synchronized"),
      "(",
      field("targets", arg_list),
      ")",
      field("body", block)
    );

    unsafe_stmt = seq(
      contextual("unsafe"),
      field("body", block)
    );

    signal_stmt = seq(
      contextual("signal"),
      field("name", ident),
      optional(seq(":", field("type", type_ref))),
      "=",
      field("value", expr),
      ";"
    );

    derived_stmt = seq(
      contextual("derived"),
      field("name", ident),
      optional(seq(":", field("type", type_ref))),
      "=",
      field("value", expr),
      ";"
    );

    effect_stmt = seq(
      contextual("effect"),
      field("body", block)
    );

    pattern_destructure = choice(
      seq("(", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), ")"),
      seq("[", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), "]"),
      seq(optional(choice(qname, ident)), "{", optional(seq(pattern_field, repeat(seq(",", pattern_field)), optional(","))), "}")
    );

    let_stmt = choice(
      seq(
        semanticToken("keyword", "let"),
        field("name", choice(ident, pattern_destructure)),
        optional(seq(":", field("type", type_ref))),
        optional(seq("=", field("value", expr))),
        ";"
      ),
      seq(
        semanticToken("keyword", "const"),
        field("name", choice(ident, pattern_destructure)),
        optional(seq(":", field("type", type_ref))),
        optional(seq("=", field("value", expr))),
        ";"
      ),
      seq(
        repeat1(annotation),
        choice(semanticToken("keyword", "let"), semanticToken("keyword", "const")),
        field("name", choice(ident, pattern_destructure)),
        optional(seq(":", field("type", type_ref))),
        optional(seq("=", field("value", expr))),
        ";"
      )
    );

    return_stmt = seq(
      semanticToken("keyword", "return"),
      optional(field("value", expr)),
      ";"
    );

    yield_stmt = seq(
      contextual("yield"),
      field("value", expr),
      ";"
    );

    if_stmt = choice(
      prec_right(1, seq(
        semanticToken("keyword", "if"),
        "(",
        field("condition", expr),
        ")",
        field("then_branch", stmt)
      )),
      prec_right(2, seq(
        semanticToken("keyword", "if"),
        "(",
        field("condition", expr),
        ")",
        field("then_branch", stmt),
        semanticToken("keyword", "else"),
        field("else_branch", stmt)
      ))
    );

    do_while_stmt = seq(
      semanticToken("keyword", "do"),
      field("body", block),
      semanticToken("keyword", "while"),
      "(",
      field("condition", expr),
      ")",
      ";"
    );

    while_stmt = seq(
      semanticToken("keyword", "while"),
      "(",
      field("condition", expr),
      ")",
      field("body", stmt)
    );

    for_stmt = seq(
      semanticToken("keyword", "for"),
      optional(contextual("await")),
      "(",
      choice(
        seq(optional(semanticToken("keyword", "let")), field("pattern", choice(ident, pattern_destructure)), semanticToken("keyword", "in"), field("iter", expr)),
        seq(
          choice(field("init", let_stmt), seq(optional(field("init", expr)), ";")),
          optional(field("condition", expr)),
          ";",
          optional(field("step", expr))
        )
      ),
      ")",
      field("body", stmt)
    );

    asm_operand = seq(
      field("reg", ident),
      choice(
        seq("=", field("in_expr", expr), "->", field("out_var", ident)),
        seq("=", field("in_expr", expr)),
        seq("->", field("out_var", ident))
      ),
      ";"
    );
    asm_stmt = seq(
      contextual("asm"),
      "(",
      field("template", str_lit),
      ")",
      choice(
        seq("{", repeat(asm_operand), "}"),
        ";"
      )
    );

    annotated_switch_stmt = seq(
      repeat1(annotation),
      switch_stmt
    );

    switch_stmt = seq(
      semanticToken("keyword", "switch"),
      "(",
      field("scrutinee", expr),
      ")",
      "{",
      choice(repeat1(choice(case_arm, default_arm)), repeat(match_arm)),
      "}"
    );

    switch_expr = seq(
      semanticToken("keyword", "switch"),
      "(",
      field("scrutinee", expr),
      ")",
      "{",
      repeat(match_arm),
      "}"
    );

    case_arm = seq(
      semanticToken("keyword", "case"),
      field("pattern", pattern),
      optional(seq(semanticToken("keyword", "if"), field("guard", bin_expr))),
      ":",
      repeat(stmt)
    );
    default_arm = seq(semanticToken("keyword", "default"), ":", repeat(stmt));
    break_stmt = seq(semanticToken("keyword", "break"), optional(field("label", ident)), ";");
    continue_stmt = seq(semanticToken("keyword", "continue"), optional(field("label", ident)), ";");

    label_stmt = seq(
      field("name", ident),
      optional(seq("(", optional(field("params", param_list)), ")")),
      ":"
    );

    jump_stmt = seq(
      semanticToken("keyword", "jump"),
      field("target", ident),
      optional(seq("(", optional(field("args", arg_list)), ")")),
      optional(seq(semanticToken("keyword", "if"), field("condition", bin_expr), semanticToken("keyword", "else"), field("else_target", ident), optional(seq("(", optional(field("else_args", arg_list)), ")")))),
      ";"
    );

    // Expressions (non-left-recursive precedence ladder)
    expr = assign_expr;

    assign_op = choice("=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", seq(">", ">="), "&&=", "||=", "??=", ".=", ".+=", ".-=", ".*=", "./=");
    assign_expr = choice(
      lambda_expr,
      cond_expr,
      prec_right(1, seq(cond_expr, assign_op, assign_expr))
    );

    cond_expr = choice(
      bin_expr,
      prec_right(2, seq(bin_expr, semanticToken("keyword", "if"), bin_expr, semanticToken("keyword", "else"), cond_expr))
    );

    lambda_param = seq(ident, optional(seq(":", type_ref)));
    lambda_param_list = seq(lambda_param, repeat(seq(",", lambda_param)));
    lambda_expr = choice(
      seq(ident, "=>", choice(block, expr)),
      seq(contextual("async"), ident, "=>", choice(block, expr)),
      seq("(", optional(lambda_param_list), ")", optional(seq(":", type_ref)), "=>", choice(block, expr)),
      seq(contextual("async"), "(", optional(lambda_param_list), ")", optional(seq(":", type_ref)), "=>", choice(block, expr))
    );

    arith_expr = passthrough(choice(
      catch_expr,
      prec_left(12, seq(field("lhs", arith_expr), field("op", "..="), field("rhs", arith_expr))),
      prec_left(12, seq(field("lhs", arith_expr), field("op", ".."), field("rhs", arith_expr))),
      prec_left(13, seq(field("lhs", arith_expr), field("op", "<<"), field("rhs", arith_expr))),
      prec_left(13, seq(field("lhs", arith_expr), field("op", seq(">", ">")), field("rhs", arith_expr))),
      prec_left(14, seq(field("lhs", arith_expr), field("op", "+"), field("rhs", arith_expr))),
      prec_left(14, seq(field("lhs", arith_expr), field("op", "-"), field("rhs", arith_expr))),
      prec_left(14, seq(field("lhs", arith_expr), field("op", ".+"), field("rhs", arith_expr))),
      prec_left(14, seq(field("lhs", arith_expr), field("op", ".-"), field("rhs", arith_expr))),
      prec_left(15, seq(field("lhs", arith_expr), field("op", "*"), field("rhs", arith_expr))),
      prec_left(15, seq(field("lhs", arith_expr), field("op", "/"), field("rhs", arith_expr))),
      prec_left(15, seq(field("lhs", arith_expr), field("op", "%"), field("rhs", arith_expr))),
      prec_left(15, seq(field("lhs", arith_expr), field("op", ".*"), field("rhs", arith_expr))),
      prec_left(15, seq(field("lhs", arith_expr), field("op", "./"), field("rhs", arith_expr))),
      prec_left(15, seq(field("lhs", arith_expr), field("op", "\\"), field("rhs", arith_expr)))
    ));

    bin_expr = passthrough(choice(
      arith_expr,
      prec_left(3, seq(field("lhs", bin_expr), field("op", "|>"), field("rhs", bin_expr))),
      prec_left(4, seq(field("lhs", bin_expr), field("op", "??"), field("rhs", bin_expr))),
      prec_left(5, seq(field("lhs", bin_expr), field("op", "||"), field("rhs", bin_expr))),
      prec_left(6, seq(field("lhs", bin_expr), field("op", "&&"), field("rhs", bin_expr))),
      prec_left(7, seq(field("lhs", bin_expr), field("op", "|"), field("rhs", bin_expr))),
      prec_left(8, seq(field("lhs", bin_expr), field("op", "^"), field("rhs", bin_expr))),
      prec_left(9, seq(field("lhs", bin_expr), field("op", "&"), field("rhs", bin_expr))),
      prec_left(10, seq(field("lhs", bin_expr), field("op", "=="), field("rhs", bin_expr))),
      prec_left(10, seq(field("lhs", bin_expr), field("op", "!="), field("rhs", bin_expr))),
      prec_left(11, seq(field("lhs", bin_expr), field("op", "<="), field("rhs", bin_expr))),
      prec_left(11, seq(field("lhs", bin_expr), field("op", ">="), field("rhs", bin_expr))),
      prec_left(11, seq(field("lhs", bin_expr), field("op", "<"), field("rhs", bin_expr))),
      prec_left(11, seq(field("lhs", bin_expr), field("op", ">"), field("rhs", bin_expr))),
      prec_left(11, seq(field("lhs", bin_expr), field("op", semanticToken("keyword", "in")), field("rhs", bin_expr))),
      prec_left(11, seq(field("lhs", bin_expr), field("op", "is"), field("rhs", bin_expr)))
    ));

    catch_expr = seq(
      unary_expr,
      optional(seq(
        semanticToken("keyword", "catch"),
        choice(
          seq("(", field("err_var", ident), ")", block),
          catch_expr
        )
      ))
    );

    await_expr = seq(
      contextual("await"),
      postfix_expr
    );

    unary_expr = prec(15, choice(
      await_expr,
      seq(choice("-", "!", "~", "*", "**", "&"), unary_expr),
      pow_expr
    ));

    pow_expr = choice(
      postfix_expr,
      seq(postfix_expr, choice("**", ".**"), unary_expr)
    );

    comp_clause = seq(
      field("expr", expr),
      repeat1(seq(semanticToken("keyword", "for"), ident, semanticToken("keyword", "in"), bin_expr)),
      optional(seq(semanticToken("keyword", "if"), field("filter", bin_expr)))
    );

    slice_item = choice(
      seq(optional(expr), ":", optional(expr), optional(seq(":", optional(expr)))),
      seq("..", optional(expr)),
      seq(expr, ".."),
      expr
    );
    index_args = seq(slice_item, repeat(seq(",", slice_item)), optional(","));

    generic_call = prec_dynamic(20, seq(
      "<",
      type_arg,
      repeat(seq(",", type_arg)),
      ">",
      choice(
        seq("(", optional(arg_list), ")"),
        seq(".", choice(qname, ident, "new", "join", "jump", "process"))
      )
    ));

    postfix_expr = prec(16, seq(
      primary_expr,
      repeat(choice(
        generic_call,
        seq(".(", optional(arg_list), ")"),
        prec(17, seq("(", optional(choice(comp_clause, arg_list)), ")")),
        seq(".", choice(qname, ident, int_lit, "*", "meta", "type", "in", "is", "from", "as", "default", "for", "new", "join", "jump", "process")),
        seq(".", "^", choice(qname, ident)),
        seq("?.", choice(
          seq("[", index_args, "]"),
          seq("(", optional(arg_list), ")"),
          qname,
          ident
        )),
        seq("..", choice(qname, "*")),
        prec(17, seq("[", index_args, "]")),
        seq(semanticToken("keyword", "as"), optional("?"), cast_type_ref),
        "++",
        "--",
        "!",
        "'"
      ))
    ));

    msx_attr_name = choice(
      ident,
      "class",
      "for",
      "type",
      "in",
      "is",
      "as",
      "from",
      "default"
    );

    msx_attr = choice(
      seq("{", "...", expr, "}"),
      seq(
        field("name", msx_attr_name),
        optional(seq("=", choice(str_lit, seq("{", expr, "}"))))
      )
    );

    msx_child = choice(
      msx_elem,
      seq("{", expr, "}"),
      str_lit,
      ident
    );

    msx_elem = choice(
      seq("<", field("tag", ident), repeat(msx_attr), choice("/>", seq(">", repeat(msx_child), "</", ident, ">"))),
      seq("<>", repeat(msx_child), "</>")
    );

    expr_block = seq("{", repeat(stmt), expr, "}");
    do_expr = seq(semanticToken("keyword", "do"), expr_block);

    macro_call_expr = prec(2, seq(
      "@",
      field("name", ident),
      optional(seq("(", optional(field("args", arg_list)), ")"))
    ));

    quote_expr = seq("quote", block);
    quote_splice_stmt = seq("$", "...", field("expr", expr), ";");
    quote_splice_expr = prec(3, choice(
      seq("$", "{", field("expr", expr), "}"),
      seq("$", field("name", ident))
    ));

    new_expr = seq(
      semanticToken("keyword", "new"),
      field("type", type_ref),
      choice(
        seq("(", optional(arg_list), ")"),
        seq("{", repeat(seq(record_item, optional(choice(",", ";")))), "}")
      )
    );

    sizeof_type_expr = seq(
      contextual("sizeof"),
      "(",
      field("name", choice(qname, ident)),
      "<",
      type_arg,
      repeat(seq(",", type_arg)),
      ">",
      ")"
    );

    template_lit = choice(
      field("text", tmpl_no_sub),
      seq(
        field("head", tmpl_head),
        field("expr", expr),
        repeat(seq(field("mid", tmpl_mid), field("expr", expr))),
        field("tail", tmpl_tail)
      )
    );

    qty_lit = prec(2, choice(
      seq(float_lit, field("unit", ident)),
      seq(int_lit, field("unit", ident))
    ));

    primary_expr = choice(
      new_expr,
      sizeof_type_expr,
      qty_lit,
      seq(".", choice(float_lit, int_lit)),
      prec(1, float_lit),
      prec(1, int_lit),
      prec(2, seq(ident, str_lit)),
      str_lit,
      template_lit,
      "true",
      "false",
      prec(1, "null"),
      msx_elem,
      switch_expr,
      do_expr,
      macro_call_expr,
      quote_expr,
      quote_splice_expr,
      seq("(", expr, optional(seq(",", optional(seq(expr, repeat(seq(",", expr)), optional(","))))), ")"),
      array_lit,
      record_lit,
      prec(1, qname),
      prec(1, ident)
    );

    arg = choice(
      seq("...", field("value", expr)),
      seq(field("name", ident), ":", field("value", expr)),
      field("value", expr)
    );
    arg_list = seq(arg, repeat(seq(",", arg)), optional(","));
    array_elem = choice(seq("...", field("value", expr)), field("value", expr));
    matrix_row = seq(array_elem, repeat(seq(",", array_elem)), optional(","));
    array_lit = seq("[", optional(choice(comp_clause, seq(matrix_row, repeat(seq(";", matrix_row)), optional(";")))), "]");
    record_item = choice(
      seq("...", field("value", expr)),
      seq(field("name", choice(ident, str_lit)), ":", field("value", expr)),
      field("name", ident)
    );
    record_lit = choice(
      seq(
        field("type_name", choice(qname, ident)),
        optional(seq("<", type_arg, repeat(seq(",", type_arg)), ">")),
        "{",
        repeat(seq(record_item, optional(choice(",", ";")))),
        "}"
      ),
      seq("{", repeat(seq(record_item, optional(choice(",", ";")))), "}")
    );
  }

  lexer {
    defaultComments = true;
    lineComment("//");
    blockComment("/*", "*/");
    modalTemplates(true);
  }

  conflicts {
    expect_budget(32, 27);
    // Generic call `<T>(x)` / generic type args vs relational `<`
    expect("shift/reduce", "<");
    expect("reduce/reduce", "<");
    // Dynamic pointer cast `as T*` / `as T**` vs binary multiplication/pow
    expect("shift/reduce", "*");
    expect("shift/reduce", "**");
    // Relational `>` vs `>>` split and `arith_expr` continuation in `bin_expr`
    expect("shift/reduce", ">");
    expect("shift/reduce", "-");
    // Pattern/type/expr ambiguities: tuple vs fn_type, let destructure
    expect("shift/reduce", "[");
    expect("shift/reduce", ",");
    expect("reduce/reduce", ",");
    // Postfix / primary / record_lit / block / optional modifiers / annotations / contextual keywords
    expect("shift/reduce", "ident");
    expect("reduce/reduce", "ident");
    expect("shift/reduce", "(");
    expect("shift/reduce", ")");
    expect("reduce/reduce", ")");
    expect("shift/reduce", "{");
    expect("reduce/reduce", "{");
    expect("shift/reduce", "}");
    expect("reduce/reduce", "}");
    expect("reduce/reduce", "str_lit");
    expect("shift/reduce", "unsafe");
    expect("shift/reduce", "async");
    expect("shift/reduce", "process");
    expect("shift/reduce", "@");
    expect("shift/reduce", "..");
  }

  recovery {
    costIdentInsert = 95;
    costBaseInsert = 110;
    costOpenerInsert = 260;
    costBaseDelete = 110;
    costSubstituteBase = 180;
    penaltyNewlineCross = 40;
    eofMaxCompletions = 4;
    pair("{", "}", 80, 80);
    pair("(", ")", 80, 80);
    pair("[", "]", 80, 80);
    sync("}", 80, 10, 3);
    sync(")", 80, 20, 2);
    sync(";", 140, 30, 3);
    sync("]", 80, 40, 2);
  }

  lsp {
    fold("block");
    fold("record_body");
    fold("contract_block");
    fold("symbolic_block");
    fold("struct_decl");
    fold("class_decl");
    fold("interface_decl");
    fold("extend_decl");
    fold("enum_decl");
    fold("mmio_decl");
    fold("fn_decl");
    fold("test_decl");
    fold("macro_fn_decl");
    fold("method_decl");
    fold("switch_stmt");
    fold("switch_expr");
    fold("try_block_stmt");
    symbol("fn_decl", 12, "name");
    symbol("macro_fn_decl", 12, "name");
    symbol("struct_decl", 23, "name");
    symbol("class_decl", 5, "name");
    symbol("enum_decl", 10, "name");
    symbol("interface_decl", 11, "name");
    symbol("newtype_decl", 26, "name");
    symbol("type_alias_decl", 26, "name");
    symbol("global_let", 13, "name");
    symbol("mmio_decl", 23, "name");
    symbol("entity_decl", 5, "name");
    primitiveType("i8");
    primitiveType("i16");
    primitiveType("i32");
    primitiveType("i64");
    primitiveType("u8");
    primitiveType("u16");
    primitiveType("u32");
    primitiveType("u64");
    primitiveType("i128");
    primitiveType("u128");
    primitiveType("f16");
    primitiveType("bf16");
    primitiveType("f32");
    primitiveType("f64");
    primitiveType("bool");
    primitiveType("void");
    primitiveType("never");
    primitiveType("usize");
    primitiveType("isize");
    primitiveType("str");
    primitiveType("v128");
    primitiveType("f32x4");
    primitiveType("f64x2");
    primitiveType("i32x4");
  }

  lexicon {
    // Arabic (ar) keyword & punctuation aliases mapped to canonical GLR token IDs
    alias("where", "ar", "حيث");
    alias("export", "ar", "صدر");
    alias("export", "ar", "صدّر");
    alias("type", "ar", "نوع");
    alias("newtype", "ar", "نوع_جديد");
    alias("enum", "ar", "تعداد");
    alias("as", "ar", "كـ");
    alias("import", "ar", "استورد");
    alias("from", "ar", "من");
    alias("meta", "ar", "وصف");
    alias("entity", "ar", "كيان");
    alias("struct", "ar", "هيكل");
    alias("class", "ar", "صنف");
    alias("interface", "ar", "سمة");
    alias("implements", "ar", "تنفيذ");
    alias("for", "ar", "لكل");
    alias("macro", "ar", "ماكرو");
    alias("function", "ar", "دالة");
    alias("declare", "ar", "أعلن");
    alias("declare", "ar", "اعلن");
    alias("let", "ar", "متغير");
    alias("const", "ar", "ثابت");
    alias("when", "ar", "عندما");
    alias("elsewhen", "ar", "والا_عندما");
    alias("else", "ar", "والا");
    alias("else", "ar", "وإلا");
    alias("equation", "ar", "معادلة");
    alias("require", "ar", "تطلب");
    alias("process", "ar", "عملية");
    alias("rule", "ar", "قاعدة");
    alias("rules", "ar", "قواعد");
    alias("if", "ar", "اذا");
    alias("if", "ar", "إذا");
    alias("comptime", "ar", "وقت_الترجمة");
    alias("true", "ar", "صحيح");
    alias("false", "ar", "خطأ");
    alias("switch", "ar", "طابق");
    alias("with", "ar", "مع");
    alias("return", "ar", "ارجع");
    alias("while", "ar", "طالما");
    alias("in", "ar", "في");
    alias("switch", "ar", "بدل");
    alias("case", "ar", "حالة");
    alias("default", "ar", "افتراضي");
    alias("break", "ar", "اكسر");
    alias("continue", "ar", "واصل");
    alias("jump", "ar", "اقفز");
    alias("is", "ar", "هو");
    alias("join", "ar", "اربط");
    alias("select", "ar", "اختر");
    alias("distinct", "ar", "مميز");
    alias("into", "ar", "الى");
    alias("into", "ar", "إلى");
    alias("quote", "ar", "اقتبس");
    alias(",", "ar", "،");
    alias(";", "ar", "؛");

    // Spanish (es) scoped lexicon (activated via @lang("es"))
    alias("function", "es", "funcion");
    alias("function", "es", "función");
    alias("let", "es", "sea");
    alias("const", "es", "constante");
    alias("struct", "es", "estructura");
    alias("if", "es", "si");
    alias("else", "es", "sino");
    alias("while", "es", "mientras");
    alias("for", "es", "para");
    alias("in", "es", "en");
    alias("return", "es", "retornar");
    alias("return", "es", "devolver");
    alias("true", "es", "verdadero");
    alias("false", "es", "falso");
    alias("import", "es", "importar");
    alias("export", "es", "exportar");

    // French (fr) scoped lexicon (activated via @lang("fr"))
    alias("function", "fr", "fonction");
    alias("let", "fr", "soit");
    alias("struct", "fr", "structure");
    alias("if", "fr", "si");
    alias("else", "fr", "sinon");
    alias("while", "fr", "tantque");
    alias("for", "fr", "pour");
    alias("in", "fr", "dans");
    alias("return", "fr", "retourner");
    alias("true", "fr", "vrai");
    alias("false", "fr", "faux");
    alias("import", "fr", "importer");
    alias("export", "fr", "exporter");

    // Japanese (ja) scoped lexicon (activated via @lang("ja"))
    alias("function", "ja", "関数");
    alias("let", "ja", "変数");
    alias("const", "ja", "定数");
    alias("struct", "ja", "構造体");
    alias("if", "ja", "もし");
    alias("else", "ja", "さもなくば");
    alias("while", "ja", "間");
    alias("for", "ja", "各");
    alias("return", "ja", "戻す");
    alias("true", "ja", "真");
    alias("false", "ja", "偽");
    alias("import", "ja", "取込");
    alias("export", "ja", "公開");
  }
}

export function main(): i32 {
  return 0;
}
