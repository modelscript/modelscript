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
        class_decl,
        interface_decl,
        extend_decl,
        mmio_decl,
        macro_fn_decl,
        fn_decl,
        global_let,
        prefix_decl,
        entity_decl,
        if_stmt,
        while_stmt,
        for_stmt,
        switch_stmt,
        with_stmt,
        return_stmt,
        throw_stmt,
        delete_stmt,
        seq(stmt_expr, ";")
      )
    );

    type_bound = seq(type_ref, repeat(seq("+", type_ref)));
    type_param = choice(
      seq(semanticToken("keyword", "const"), ident, ":", type_ref),
      seq(ident, optional(seq(":", type_bound)))
    );
    type_params = seq("<", type_param, repeat(seq(",", type_param)), ">");
    where_pred = seq(ident, ":", type_bound);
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

    import_scoped_path = seq(field("scope", ident), ":", field("pkg", ident));

    reexport_spec = seq(ident, optional(seq(semanticToken("keyword", "as"), ident)));
    reexport_list = seq(reexport_spec, repeat(seq(",", reexport_spec)), optional(","));
    reexport_decl = seq(
      semanticToken("keyword", "export"),
      choice("*", seq("{", optional(reexport_list), "}")),
      semanticToken("keyword", "from"),
      field("path", choice(str_lit, import_scoped_path, ident)),
      ";"
    );

    type_alias_decl = seq(
      optional(modifiers),
      semanticToken("keyword", "type"),
      field("name", ident),
      optional(field("type_params", type_params)),
      "=",
      field("target", type_ref),
      optional(seq(semanticToken("keyword", "where"), field("predicate", expr))),
      ";"
    );

    newtype_decl = seq(
      optional(modifiers),
      "newtype",
      field("name", ident),
      "=",
      field("base", type_ref),
      ";"
    );

    enum_variant_field = choice(
      seq(field("name", ident), ":", field("type", type_ref)),
      type_ref
    );

    enum_variant = seq(
      field("name", ident),
      optional(choice(
        seq("=", expr),
        seq("(", optional(seq(enum_variant_field, repeat(seq(",", enum_variant_field)), optional(","))), ")")
      ))
    );

    enum_decl = seq(
      optional(modifiers),
      "enum",
      field("name", ident),
      optional(field("type_params", type_params)),
      "{",
      optional(seq(enum_variant, repeat(seq(",", enum_variant)), optional(","))),
      "}"
    );

    annotation = seq(
      "@",
      field("name", ident),
      optional(seq("(", optional(arg_list), ")"))
    );

    import_spec = seq(
      ident,
      optional(seq(semanticToken("keyword", "as"), ident))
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
            seq("*", semanticToken("keyword", "as"), ident),
            seq("{", optional(import_list), "}")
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
      optional(modifiers),
      semanticToken("keyword", "meta"),
      field("name", ident),
      optional(seq(":", type_ref)),
      record_body
    );

    entity_decl = seq(
      optional(modifiers),
      choice(semanticToken("keyword", "entity"), field("metaclass", ident)),
      field("name", ident),
      optional(seq(":", type_ref)),
      record_body
    );

    struct_decl = seq(
      optional(modifiers),
      semanticToken("keyword", "struct"),
      field("name", ident),
      optional(field("type_params", type_params)),
      optional(seq(semanticToken("keyword", "implements"), type_list)),
      optional(where_clause),
      "{",
      repeat(choice(method_decl, require_stmt, field_decl)),
      "}"
    );

    class_decl = seq(
      optional(modifiers),
      semanticToken("keyword", "class"),
      field("name", ident),
      optional(field("type_params", type_params)),
      optional(seq(semanticToken("keyword", "extends"), field("base", type_ref))),
      optional(seq(semanticToken("keyword", "implements"), type_list)),
      optional(where_clause),
      "{",
      repeat(choice(method_decl, require_stmt, field_decl)),
      "}"
    );

    interface_decl = choice(
      seq(
        optional(modifiers),
        semanticToken("keyword", "interface"),
        field("name", ident),
        optional(field("type_params", type_params)),
        "(",
        optional(param_list),
        ")",
        optional(seq(":", field("return_type", type_ref))),
        optional(throws_clause),
        optional(seq(semanticToken("keyword", "extends"), type_list)),
        repeat(sig_contract_clause),
        ";"
      ),
      seq(
        optional(modifiers),
        semanticToken("keyword", "interface"),
        field("name", ident),
        optional(field("type_params", type_params)),
        optional(seq(semanticToken("keyword", "extends"), type_list)),
        "{",
        repeat(choice(method_decl, require_stmt)),
        "}"
      )
    );

    extend_decl = seq(
      optional(modifiers),
      semanticToken("keyword", "extend"),
      optional(field("type_params", type_params)),
      field("target", type_ref),
      optional(seq(semanticToken("keyword", "implements"), type_list)),
      optional(where_clause),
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
      optional(modifiers),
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
      optional(param_list),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      block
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
      seq("require", contract_block),
      seq(contextual("ensure"), contract_block)
    );

    require_stmt = seq(
      "require",
      choice(contract_block, seq(expr, ";"))
    );

    ensure_stmt = seq(
      contextual("ensure"),
      choice(contract_block, seq(expr, ";"))
    );

    invariant_stmt = seq(
      contextual("invariant"),
      choice(contract_block, seq(expr, ";"))
    );

    decreases_stmt = seq(
      contextual("decreases"),
      expr,
      ";"
    );

    using_stmt = seq(
      contextual("using"),
      field("name", ident),
      optional(seq(":", type_ref)),
      "=",
      expr,
      ";"
    );

    fn_decl = seq(
      optional(modifiers),
      optional(contextual("async")),
      semanticToken("keyword", "function"),
      field("name", ident),
      optional(field("type_params", type_params)),
      "(",
      optional(param_list),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      optional(throws_clause),
      optional(seq(semanticToken("keyword", "implements"), type_list)),
      optional(where_clause),
      choice(
        block,
        seq(repeat(sig_contract_clause), ";")
      )
    );

    method_decl = seq(
      repeat(annotation),
      optional(modifiers),
      optional(contextual("async")),
      optional(choice(contextual("get"), contextual("set"))),
      field("name", choice(ident, "new", "join", "jump", "process")),
      optional(field("type_params", type_params)),
      "(",
      optional(param_list),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      optional(throws_clause),
      optional(where_clause),
      choice(
        block,
        seq(repeat(sig_contract_clause), ";")
      )
    );

    global_let = seq(
      optional(modifiers),
      choice(semanticToken("keyword", "let"), semanticToken("keyword", "const")),
      field("name", ident),
      optional(seq(":", type_ref)),
      optional(seq("=", expr)),
      ";"
    );

    // Members & Types
    record_body = seq("{", repeat(record_member), "}");

    block_decl = seq(field("kw", ident), ident_list, ";");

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
      type_ref,
      optional(seq("=", expr)),
      optional(choice(",", ";"))
    );

    when_stmt = seq(
      "when",
      "(",
      expr,
      ")",
      block,
      repeat(seq("elsewhen", "(", expr, ")", block)),
      optional(seq(semanticToken("keyword", "else"), block))
    );

    symbolic_block = choice(
      seq(
        choice("equation", "require", "process", "rule", "rules", ident),
        "{",
        repeat(choice(if_stmt, for_stmt, when_stmt, let_stmt, seq(expr, ";"))),
        "}"
      ),
      seq(
        repeat1(annotation),
        choice("equation", "require", "process", "rule", "rules", ident),
        "{",
        repeat(choice(if_stmt, for_stmt, when_stmt, let_stmt, seq(expr, ";"))),
        "}"
      )
    );

    prop_decl = seq(
      choice(
        seq(field("kind", ident), field("name", choice(ident, str_lit))),
        field("name", choice(ident, str_lit))
      ),
      choice(
        record_lit,
        seq(":", type_ref, choice(seq("=", expr), record_lit)),
        seq(":", fn_type),
        seq(":", tuple_type),
        seq(
          ":",
          field("name", choice(qname, ident)),
          "<",
          type_arg,
          repeat(seq(",", type_arg)),
          ">"
        ),
        seq(":", type_primary, "*"),
        seq(":", type_primary, "**"),
        seq(":", type_primary, "?"),
        seq(":", type_primary, "[", "]"),
        seq(":", type_primary, "[", choice(int_lit, ident), "]"),
        seq(":", expr),
        seq("=", expr)
      ),
      optional(choice(",", ";"))
    );

    field_decl = seq(
      repeat(annotation),
      optional(modifiers),
      field("name", choice(ident, "meta", "type")),
      choice(
        seq(":", field("type", type_ref), optional(seq("=", expr))),
        seq("=", expr)
      ),
      ";"
    );

    param_list = seq(param, repeat(seq(",", param)), optional(","));
    param = seq(field("name", ident), ":", field("type", type_ref), optional(seq("=", expr)));
    ident_list = seq(ident, repeat(seq(",", ident)), optional(","));

    qname = seq(field("prefix", ident), "::", field("local", ident));

    prefix_decl = seq(
      contextual("prefix"),
      ident,
      "=",
      str_lit,
      ";"
    );

    type_list = seq(type_ref, repeat(seq(",", type_ref)), optional(","));
    fn_type_param = seq(optional(seq(ident, ":")), type_ref);
    fn_type_params = seq(fn_type_param, repeat(seq(",", fn_type_param)), optional(","));
    fn_type = seq("(", optional(fn_type_params), ")", "=>", type_ref);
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
    type_arg = choice(type_ref, unit_type_expr, int_lit);
    type_base = choice(fn_type, tuple_type, seq("(", type_ref, ")"), qname, ident);
    type_primary = choice(
      seq(
        field("name", choice(qname, ident)),
        "<",
        type_arg,
        repeat(seq(",", type_arg)),
        ">"
      ),
      prec(2, seq(type_primary, "*")),
      prec(2, seq(type_primary, "**")),
      prec(2, seq(type_primary, "?")),
      prec(2, seq(type_primary, "[", "]")),
      prec(2, seq(type_primary, "[", choice(int_lit, ident), "]")),
      type_base
    );
    union_member = prec(1, choice("null", type_primary));
    type_ref = prec(1, choice(union_member, seq(type_ref, "|", union_member)));
    cast_type_primary = choice(
      seq(
        field("name", choice(qname, ident)),
        "<",
        type_arg,
        repeat(seq(",", type_arg)),
        ">"
      ),
      seq(cast_type_primary, "*"),
      seq(cast_type_primary, "**"),
      seq(cast_type_primary, "?"),
      seq(cast_type_primary, "[", "]"),
      type_base
    );
    cast_union_member = choice("null", cast_type_primary);
    cast_type_ref = cast_type_primary;

    // Statements & IR CFG
    block = seq("{", repeat(stmt), "}");

    stmt_expr = assign_expr;

    stmt = choice(
      block,
      let_stmt,
      using_stmt,
      require_stmt,
      ensure_stmt,
      invariant_stmt,
      decreases_stmt,
      signal_stmt,
      derived_stmt,
      effect_stmt,
      return_stmt,
      throw_stmt,
      try_block_stmt,
      delete_stmt,
      prefix_decl,
      comptime_if_stmt,
      if_stmt,
      do_while_stmt,
      while_stmt,
      for_stmt,
      switch_stmt,
      with_stmt,
      critical_stmt,
      break_stmt,
      continue_stmt,
      jump_stmt,
      label_stmt,
      ";",
      seq(stmt_expr, ";")
    );

    throw_stmt = seq(semanticToken("keyword", "throw"), expr, ";");
    try_block_stmt = seq(
      semanticToken("keyword", "try"),
      block,
      choice(
        seq(
          semanticToken("keyword", "catch"),
          optional(seq("(", field("err_var", ident), ")")),
          block,
          optional(seq(contextual("finally"), block))
        ),
        seq(
          contextual("finally"),
          block
        )
      )
    );
    delete_stmt = seq(
      semanticToken("keyword", "delete"),
      optional(seq("<", field("allocator", type_ref), ">")),
      expr,
      ";"
    );

    comptime_if_stmt = seq(
      semanticToken("keyword", "if"),
      "comptime",
      "(",
      field("condition", expr),
      ")",
      stmt,
      optional(seq(semanticToken("keyword", "else"), stmt))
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
      pattern,
      optional(seq(semanticToken("keyword", "if"), bin_expr)),
      "=>",
      choice(block, return_stmt, seq(expr, optional(";"))),
      optional(",")
    );

    with_stmt = seq(
      "with",
      "(",
      expr,
      ")",
      block
    );

    critical_stmt = seq(
      contextual("critical"),
      block
    );

    signal_stmt = seq(
      contextual("signal"),
      field("name", ident),
      optional(seq(":", type_ref)),
      "=",
      expr,
      ";"
    );

    derived_stmt = seq(
      contextual("derived"),
      field("name", ident),
      optional(seq(":", type_ref)),
      "=",
      expr,
      ";"
    );

    effect_stmt = seq(
      contextual("effect"),
      block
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
        optional(seq(":", type_ref)),
        optional(seq("=", expr)),
        ";"
      ),
      seq(
        semanticToken("keyword", "const"),
        field("name", choice(ident, pattern_destructure)),
        optional(seq(":", type_ref)),
        optional(seq("=", expr)),
        ";"
      ),
      seq(
        repeat1(annotation),
        choice(semanticToken("keyword", "let"), semanticToken("keyword", "const")),
        field("name", choice(ident, pattern_destructure)),
        optional(seq(":", type_ref)),
        optional(seq("=", expr)),
        ";"
      )
    );

    return_stmt = seq(
      semanticToken("keyword", "return"),
      optional(expr),
      ";"
    );

    if_stmt = seq(
      semanticToken("keyword", "if"),
      "(",
      field("condition", expr),
      ")",
      stmt,
      optional(seq(semanticToken("keyword", "else"), stmt))
    );

    do_while_stmt = seq(
      semanticToken("keyword", "do"),
      block,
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
      stmt
    );

    for_stmt = seq(
      semanticToken("keyword", "for"),
      "(",
      choice(
        seq(optional(semanticToken("keyword", "let")), choice(ident, pattern_destructure), semanticToken("keyword", "in"), expr),
        seq(
          choice(let_stmt, seq(optional(expr), ";")),
          optional(expr),
          ";",
          optional(expr)
        )
      ),
      ")",
      stmt
    );

    switch_stmt = seq(
      semanticToken("keyword", "switch"),
      "(",
      field("scrutinee", expr),
      ")",
      "{",
      choice(repeat1(choice(case_arm, default_arm)), repeat1(match_arm), blank),
      "}"
    );

    switch_expr = seq(
      semanticToken("keyword", "switch"),
      "(",
      field("scrutinee", expr),
      ")",
      "{",
      choice(repeat1(match_arm), blank),
      "}"
    );

    case_arm = seq(
      semanticToken("keyword", "case"),
      pattern,
      optional(seq(semanticToken("keyword", "if"), bin_expr)),
      ":",
      repeat(stmt)
    );
    default_arm = seq(semanticToken("keyword", "default"), ":", repeat(stmt));
    break_stmt = seq(semanticToken("keyword", "break"), optional(field("label", ident)), ";");
    continue_stmt = seq(semanticToken("keyword", "continue"), optional(field("label", ident)), ";");

    label_stmt = seq(
      field("name", ident),
      optional(seq("(", optional(param_list), ")")),
      ":"
    );

    jump_stmt = seq(
      semanticToken("keyword", "jump"),
      ident,
      optional(seq("(", optional(arg_list), ")")),
      optional(seq(semanticToken("keyword", "if"), bin_expr, semanticToken("keyword", "else"), ident, optional(seq("(", optional(arg_list), ")")))),
      ";"
    );

    // Expressions (non-left-recursive precedence ladder)
    expr = assign_expr;

    assign_op = choice("=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", seq(">", ">="), "&&=", "||=", "??=");
    assign_expr = prec(1, choice(
      lambda_expr,
      cond_expr,
      seq(cond_expr, assign_op, assign_expr)
    ));

    cond_expr = prec(2, choice(
      bin_expr,
      seq(bin_expr, semanticToken("keyword", "if"), bin_expr, semanticToken("keyword", "else"), cond_expr)
    ));

    lambda_param = seq(ident, optional(seq(":", type_ref)));
    lambda_param_list = seq(lambda_param, repeat(seq(",", lambda_param)));
    lambda_expr = choice(
      seq(ident, "=>", choice(block, expr)),
      seq(contextual("async"), ident, "=>", choice(block, expr)),
      seq("(", optional(lambda_param_list), ")", optional(seq(":", type_ref)), "=>", choice(block, expr)),
      seq(contextual("async"), "(", optional(lambda_param_list), ")", optional(seq(":", type_ref)), "=>", choice(block, expr))
    );

    bin_op = choice(
      "|>", "??", "||", "&&", "|", "^", "&",
      "==", "!=", "<=", ">=", "<", ">",
      semanticToken("keyword", "in"), "is",
      "..=", "..", "<<", seq(">", ">"),
      "+", "-", ".+", ".-", "*", "/", "%", ".*", "./"
    );
    bin_expr = prec(3, choice(
      catch_expr,
      seq(bin_expr, bin_op, catch_expr)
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
      expr,
      repeat1(seq(semanticToken("keyword", "for"), ident, semanticToken("keyword", "in"), bin_expr)),
      optional(seq(semanticToken("keyword", "if"), bin_expr))
    );

    slice_item = choice(
      seq(optional(expr), ":", optional(expr), optional(seq(":", optional(expr)))),
      seq("..", optional(expr)),
      seq(expr, ".."),
      expr
    );
    index_args = seq(slice_item, repeat(seq(",", slice_item)), optional(","));

    postfix_expr = prec(16, seq(
      primary_expr,
      repeat(choice(
        seq("<", type_arg, repeat(seq(",", type_arg)), ">", choice(
          seq("(", optional(arg_list), ")"),
          seq(".", choice(qname, ident, "new", "join", "jump", "process"))
        )),
        seq(".(", optional(arg_list), ")"),
        seq("(", optional(choice(comp_clause, arg_list)), ")"),
        seq(".", choice(qname, ident, "*", "meta", "type", "in", "is", "from", "as", "default", "for", "new", "join", "jump", "process")),
        seq(".", "^", choice(qname, ident)),
        seq("?.", choice(
          seq("[", index_args, "]"),
          seq("(", optional(arg_list), ")"),
          qname,
          ident
        )),
        seq("..", choice(qname, "*")),
        seq("[", index_args, "]"),
        seq(semanticToken("keyword", "as"), optional("?"), cast_type_ref),
        "++",
        "--",
        "!"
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

    msx_attr = seq(
      field("name", msx_attr_name),
      optional(seq("=", choice(str_lit, seq("{", expr, "}"))))
    );

    msx_child = choice(
      msx_elem,
      seq("{", expr, "}"),
      str_lit
    );

    msx_elem = choice(
      seq("<", ident, repeat(msx_attr), choice("/>", seq(">", repeat(msx_child), "</", ident, ">"))),
      seq("<>", repeat(msx_child), "</>")
    );

    expr_block = seq("{", repeat(stmt), expr, "}");
    do_expr = seq(semanticToken("keyword", "do"), expr_block);

    macro_call_expr = seq(
      "@",
      field("name", ident),
      optional(seq("(", optional(arg_list), ")"))
    );

    quote_expr = seq("quote", block);

    new_expr = seq(
      semanticToken("keyword", "new"),
      optional(seq("<", field("allocator", type_ref), ">")),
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

    qty_lit = seq(choice(float_lit, int_lit), field("unit", ident));

    primary_expr = choice(
      new_expr,
      sizeof_type_expr,
      qty_lit,
      float_lit,
      int_lit,
      seq(ident, str_lit),
      str_lit,
      template_lit,
      "true",
      "false",
      "null",
      msx_elem,
      switch_expr,
      do_expr,
      macro_call_expr,
      quote_expr,
      seq("(", expr, optional(seq(",", optional(seq(expr, repeat(seq(",", expr)), optional(","))))), ")"),
      array_lit,
      record_lit,
      qname,
      ident
    );

    arg = choice(seq(field("name", ident), ":", expr), expr);
    arg_list = seq(arg, repeat(seq(",", arg)), optional(","));
    array_elem = choice(seq("...", expr), expr);
    array_lit = seq("[", optional(choice(comp_clause, seq(array_elem, repeat(seq(",", array_elem)), optional(",")))), "]");
    record_item = choice(
      seq("...", expr),
      seq(field("name", choice(ident, str_lit)), ":", expr),
      field("name", ident)
    );
    record_lit = choice(
      seq(
        choice(qname, ident),
        optional(seq("<", type_arg, repeat(seq(",", type_arg)), ">")),
        "{",
        repeat(seq(record_item, optional(choice(",", ";")))),
        "}"
      ),
      seq("{", repeat(seq(record_item, optional(choice(",", ";")))), "}")
    );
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
