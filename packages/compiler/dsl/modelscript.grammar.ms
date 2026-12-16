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
        meta_decl,
        newtype_decl,
        type_alias_decl,
        enum_decl,
        comptime_if_stmt,
        struct_decl,
        class_decl,
        trait_decl,
        impl_decl,
        macro_fn_decl,
        fn_decl,
        ir_fn_decl,
        global_let,
        prefix_decl,
        entity_decl,
        expr,
        if_stmt,
        while_stmt,
        for_stmt,
        switch_stmt,
        match_stmt,
        with_stmt,
        return_stmt,
        defer_stmt,
        seq(expr, ";")
      )
    );

    type_bound = seq(type_ref, repeat(seq("+", type_ref)));
    type_param = seq(ident, optional(seq(":", type_bound)));
    type_params = seq("<", type_param, repeat(seq(",", type_param)), ">");
    where_pred = seq(ident, ":", type_bound);
    where_clause = seq(semanticToken("keyword", "where"), where_pred, repeat(seq(",", where_pred)), optional(","));

    type_alias_decl = seq(
      optional(semanticToken("keyword", "export")),
      semanticToken("keyword", "type"),
      field("name", ident),
      optional(field("type_params", type_params)),
      "=",
      field("target", type_ref),
      ";"
    );

    newtype_decl = seq(
      optional(semanticToken("keyword", "export")),
      "newtype",
      field("name", ident),
      "=",
      field("base", type_ref),
      ";"
    );

    enum_variant = seq(
      field("name", ident),
      optional(choice(seq("=", expr), seq("(", optional(type_ref), ")")))
    );

    enum_decl = seq(
      optional(semanticToken("keyword", "export")),
      "enum",
      field("name", ident),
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
      optional(seq("{", optional(import_list), "}", semanticToken("keyword", "from"))),
      field("path", str_lit),
      optional(";")
    );

    meta_decl = seq(
      optional(semanticToken("keyword", "export")),
      semanticToken("keyword", "meta"),
      field("name", ident),
      optional(seq(":", type_ref)),
      record_body
    );

    entity_decl = seq(
      optional(semanticToken("keyword", "export")),
      choice(semanticToken("keyword", "entity"), field("metaclass", ident)),
      field("name", ident),
      optional(seq(":", type_ref)),
      record_body
    );

    struct_decl = seq(
      optional(semanticToken("keyword", "export")),
      semanticToken("keyword", "struct"),
      field("name", ident),
      optional(field("type_params", type_params)),
      optional(where_clause),
      "{",
      repeat(choice(fn_decl, field_decl)),
      "}"
    );

    class_decl = seq(
      optional(semanticToken("keyword", "export")),
      semanticToken("keyword", "class"),
      field("name", ident),
      optional(field("type_params", type_params)),
      optional(where_clause),
      "{",
      repeat(choice(fn_decl, field_decl)),
      "}"
    );

    trait_decl = seq(
      optional(semanticToken("keyword", "export")),
      "trait",
      field("name", ident),
      optional(field("type_params", type_params)),
      "{",
      repeat(fn_decl),
      "}"
    );

    impl_decl = seq(
      "impl",
      optional(field("type_params", type_params)),
      field("trait", ident),
      semanticToken("keyword", "for"),
      field("target", type_ref),
      optional(where_clause),
      "{",
      repeat(fn_decl),
      "}"
    );

    macro_fn_decl = seq(
      semanticToken("keyword", "macro"),
      choice(semanticToken("keyword", "fn"), semanticToken("keyword", "function")),
      field("name", ident),
      "(",
      optional(param_list),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      block
    );

    fn_decl = seq(
      optional(semanticToken("keyword", "export")),
      optional(semanticToken("keyword", "declare")),
      choice(semanticToken("keyword", "fn"), semanticToken("keyword", "function")),
      field("name", ident),
      optional(field("type_params", type_params)),
      "(",
      optional(param_list),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      optional(where_clause),
      choice(block, ";")
    );

    ir_fn_decl = seq(
      optional(semanticToken("keyword", "export")),
      semanticToken("keyword", "ir"),
      optional(seq("(", ident, ")")),
      field("name", ident),
      "(",
      optional(param_list),
      ")",
      optional(seq(":", field("return_type", type_ref))),
      block
    );

    global_let = seq(
      optional(semanticToken("keyword", "export")),
      choice(semanticToken("keyword", "let"), semanticToken("keyword", "const")),
      field("name", ident),
      optional(seq(":", type_ref)),
      optional(seq("=", expr)),
      optional(";")
    );

    // Members & Types
    record_body = seq("{", repeat(record_member), "}");

    record_member = choice(
      symbolic_block,
      fn_decl,
      table_decl,
      prop_decl,
      annotated_prop_decl
    );

    table_row = seq(expr, repeat(seq(",", expr)), optional(","));

    table_decl = seq(
      field("kw", ident),
      field("type", ident),
      "(",
      ident_list,
      ")",
      "{",
      repeat(seq(table_row, optional(";"))),
      "}"
    );

    annotated_prop_decl = seq(
      repeat1(annotation),
      field("name", ident),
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

    connect_stmt = seq(
      "connect",
      "(",
      expr,
      ",",
      expr,
      repeat(seq(",", expr)),
      optional(","),
      ")",
      optional(";")
    );

    symbolic_block = seq(
      repeat(annotation),
      choice("equation", "require", "process", "rule", "rules", ident),
      "{",
      repeat(choice(if_stmt, for_stmt, when_stmt, connect_stmt, let_stmt, seq(expr, optional(";")))),
      "}"
    );

    prop_decl = seq(
      field("name", choice(ident, str_lit)),
      choice(
        record_lit,
        seq(":", type_ref, optional(choice(seq("=", expr), record_lit))),
        seq(":", expr),
        seq("=", expr)
      ),
      optional(choice(",", ";"))
    );

    field_decl = seq(
      repeat(annotation),
      field("name", choice(ident, "meta", "type")),
      choice(
        seq(":", field("type", type_ref), optional(seq("=", expr))),
        seq("=", expr)
      ),
      optional(";")
    );

    param_list = seq(param, repeat(seq(",", param)), optional(","));
    param = seq(field("name", ident), ":", field("type", type_ref), optional(seq("=", expr)));
    ident_list = seq(ident, repeat(seq(",", ident)), optional(","));

    qname = seq(field("prefix", ident), ":", field("local", ident));

    prefix_decl = seq(
      ident,
      ident,
      "=",
      str_lit,
      optional(";")
    );

    type_list = seq(type_ref, repeat(seq(",", type_ref)), optional(","));
    fn_type = seq("(", optional(type_list), ")", "=>", type_ref);
    tuple_type = seq("(", type_ref, ",", optional(type_list), ")");
    array_type = seq("[", type_ref, optional(seq(";", expr)), "]");
    type_base = choice(fn_type, tuple_type, array_type, qname, ident);
    type_arg_prefix = repeat(seq(type_ref, ","));
    type_ref_gt1 = seq(
      field("name", choice(qname, ident)),
      "<",
      choice(
        seq(type_ref, repeat(seq(",", type_ref)), ">>"),
        seq(type_arg_prefix, type_ref_gt1, ">")
      )
    );
    type_ref = choice(
      seq(
        field("name", choice(qname, ident)),
        "<",
        choice(
          seq(type_arg_prefix, type_ref_gt1),
          seq(type_ref, repeat(seq(",", type_ref)), ">")
        )
      ),
      type_base
    );

    // Statements & IR CFG
    block = seq("{", repeat(stmt), "}");

    stmt = choice(
      block,
      let_stmt,
      return_stmt,
      prefix_decl,
      comptime_if_stmt,
      if_stmt,
      while_stmt,
      for_stmt,
      switch_stmt,
      match_stmt,
      with_stmt,
      break_stmt,
      continue_stmt,
      defer_stmt,
      jump_stmt,
      label_stmt,
      ";",
      seq(expr, ";")
    );

    defer_stmt = seq(choice("defer", "errdefer"), stmt);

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
    pattern_atom = choice(
      float_lit,
      int_lit,
      str_lit,
      "true",
      "false",
      seq("(", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), ")"),
      seq("[", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), "]"),
      seq(
        choice(qname, ident),
        optional(choice(
          seq("(", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), ")"),
          seq("{", optional(seq(pattern_field, repeat(seq(",", pattern_field)), optional(","))), "}")
        ))
      )
    );
    pattern = seq(pattern_atom, repeat(seq("|", pattern_atom)));

    match_arm = seq(
      pattern,
      optional(seq(semanticToken("keyword", "if"), expr)),
      "=>",
      choice(block, return_stmt, seq(expr, ";")),
      optional(",")
    );

    match_stmt = seq(
      "match",
      "(",
      field("scrutinee", expr),
      ")",
      "{",
      repeat(match_arm),
      "}"
    );

    with_stmt = seq(
      "with",
      "(",
      expr,
      ")",
      block
    );

    pattern_destructure = choice(
      seq("(", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), ")"),
      seq("[", optional(seq(pattern, repeat(seq(",", pattern)), optional(","))), "]"),
      seq(choice(qname, ident), "{", optional(seq(pattern_field, repeat(seq(",", pattern_field)), optional(","))), "}")
    );

    let_stmt = seq(
      semanticToken("keyword", "let"),
      field("name", choice(ident, pattern_destructure)),
      optional(seq(":", type_ref)),
      optional(seq("=", expr)),
      ";"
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
        seq(choice(ident, pattern_destructure), semanticToken("keyword", "in"), expr),
        seq(
          optional(choice(let_stmt, seq(expr, ";"), ";")),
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
      expr,
      ")",
      "{",
      repeat(choice(case_arm, default_arm)),
      "}"
    );

    case_arm = seq(semanticToken("keyword", "case"), expr, ":", repeat(stmt));
    default_arm = seq(semanticToken("keyword", "default"), ":", repeat(stmt));
    break_stmt = seq(semanticToken("keyword", "break"), ";");
    continue_stmt = seq(semanticToken("keyword", "continue"), ";");

    label_stmt = seq(
      field("name", ident),
      optional(seq("(", optional(param_list), ")")),
      ":"
    );

    jump_stmt = seq(
      semanticToken("keyword", "jump"),
      ident,
      optional(seq("(", optional(arg_list), ")")),
      optional(seq(semanticToken("keyword", "if"), expr, semanticToken("keyword", "else"), ident, optional(seq("(", optional(arg_list), ")")))),
      ";"
    );

    // Expressions (non-left-recursive precedence ladder)
    expr = assign_expr;

    assign_expr = prec(1, choice(
      lambda_expr,
      from_query_expr,
      seq(
        ternary_expr,
        optional(seq(choice("=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^="), assign_expr))
      )
    ));

    lambda_param = seq(ident, optional(seq(":", type_ref)));
    lambda_param_list = seq(lambda_param, repeat(seq(",", lambda_param)));
    lambda_expr = choice(
      seq(ident, "=>", choice(block, expr)),
      seq("(", optional(lambda_param_list), ")", "=>", choice(block, expr))
    );

    ternary_expr = prec(2, seq(
      coalesce_expr,
      optional(seq("?", expr, ":", ternary_expr))
    ));

    coalesce_expr = prec(3, seq(or_expr, repeat(seq("??", or_expr))));
    or_expr = prec(4, seq(and_expr, repeat(seq("||", and_expr))));
    and_expr = prec(5, seq(bitor_expr, repeat(seq("&&", bitor_expr))));
    bitor_expr = prec(6, seq(bitxor_expr, repeat(seq("|", bitxor_expr))));
    bitxor_expr = prec(7, seq(bitand_expr, repeat(seq("^", bitand_expr))));
    bitand_expr = prec(8, seq(eq_expr, repeat(seq("&", eq_expr))));
    eq_expr = prec(9, seq(rel_expr, repeat(seq(choice("==", "!="), rel_expr))));
    rel_expr = prec(10, seq(range_expr, repeat(seq(choice("<=", ">=", "<", ">", semanticToken("keyword", "in"), "is"), range_expr))));
    range_expr = prec(11, seq(shift_expr, optional(seq("..", shift_expr))));
    shift_expr = prec(12, seq(add_expr, repeat(seq(choice("<<", ">>"), add_expr))));
    add_expr = prec(13, seq(mul_expr, repeat(seq(choice("+", "-", ".+", ".-"), mul_expr))));
    mul_expr = prec(14, seq(unary_expr, repeat(seq(choice("*", "/", "%", ".*", "./"), unary_expr))));

    unary_expr = prec(15, choice(
      seq(choice("-", "!", "~", "*", "**", "&"), unary_expr),
      pow_expr
    ));

    pow_expr = seq(
      postfix_expr,
      optional(seq(choice("**", ".**"), unary_expr))
    );

    comp_clause = seq(
      expr,
      semanticToken("keyword", "for"),
      ident,
      semanticToken("keyword", "in"),
      expr,
      optional(seq(semanticToken("keyword", "if"), expr))
    );

    slice_item = choice(
      seq(optional(expr), ":", optional(expr), optional(seq(":", optional(expr)))),
      expr
    );
    index_args = seq(slice_item, repeat(seq(",", slice_item)), optional(","));

    postfix_expr = prec(16, seq(
      primary_expr,
      repeat(choice(
        seq("<", type_ref, ">", "(", optional(arg_list), ")"),
        seq(".(", optional(arg_list), ")"),
        seq("(", optional(choice(comp_clause, arg_list)), ")"),
        seq(".", choice(qname, ident, "*", "meta", "type")),
        seq(".", "^", choice(qname, ident)),
        seq("?.", choice(qname, ident)),
        seq("..", choice(qname, "*")),
        seq("[", index_args, "]"),
        seq(semanticToken("keyword", "as"), type_ref),
        "++",
        "--",
        ".?"
      ))
    ));

    from_clause = choice(
      seq(semanticToken("keyword", "from"), ident, semanticToken("keyword", "in"), expr),
      seq(semanticToken("keyword", "let"), ident, "=", expr),
      seq(ident, "join", ident, semanticToken("keyword", "in"), expr, ident, expr),
      seq("join", ident, semanticToken("keyword", "in"), expr, ident, expr),
      seq(ident, ident, ident, semanticToken("keyword", "in"), expr, ident, expr),
      seq(ident, ident, semanticToken("keyword", "in"), expr, ident, expr),
      seq(semanticToken("keyword", "select"), optional("distinct"), expr),
      seq(ident, ident, expr, "into", ident),
      seq(ident, ident, expr, optional(ident)),
      seq(choice(ident, "where"), expr)
    );

    from_query_expr = seq(
      semanticToken("keyword", "from"),
      ident,
      semanticToken("keyword", "in"),
      expr,
      repeat(from_clause)
    );

    graph_query_expr = seq(ident, "{", repeat(choice(seq("(", expr, ")"), seq("[", expr, "]"), seq("where", expr), seq("select", expr), expr, ident, ":", "-", "->")), "}");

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
      seq("<", ident, repeat(msx_attr), "/>"),
      seq("<", ident, repeat(msx_attr), ">", repeat(msx_child), "</", ident, ">"),
      seq("<>", repeat(msx_child), "</>")
    );

    if_expr = seq(
      semanticToken("keyword", "if"),
      "(",
      field("condition", expr),
      ")",
      semanticToken("keyword", "then"),
      expr,
      semanticToken("keyword", "else"),
      expr
    );

    match_expr = seq(
      "match",
      "(",
      field("scrutinee", expr),
      ")",
      "{",
      repeat(match_arm),
      "}"
    );

    macro_call_expr = seq(
      "@",
      field("name", ident),
      optional(seq("(", optional(arg_list), ")"))
    );

    quote_expr = seq("quote", block);

    qty_lit = seq(choice(float_lit, int_lit), field("unit", ident));

    primary_expr = choice(
      qty_lit,
      float_lit,
      int_lit,
      seq(ident, str_lit),
      str_lit,
      "true",
      "false",
      graph_query_expr,
      msx_elem,
      if_expr,
      match_expr,
      macro_call_expr,
      quote_expr,
      seq("(", expr, optional(seq(",", optional(seq(expr, repeat(seq(",", expr)), optional(","))))), ")"),
      array_lit,
      record_lit,
      qname,
      ident
    );

    arg_list = seq(expr, repeat(seq(",", expr)), optional(","));
    array_elem = choice(seq("...", expr), expr);
    array_lit = seq("[", optional(choice(comp_clause, seq(array_elem, repeat(seq(",", array_elem)), optional(",")))), "]");
    record_item = choice(
      seq("...", expr),
      seq(field("name", choice(ident, str_lit)), choice(":", "="), expr)
    );
    record_lit = seq(optional(seq(ident, optional(seq("<", type_ref, ">")))), "{", repeat(seq(record_item, optional(choice(",", ";")))), "}");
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
    alias("trait", "ar", "سمة");
    alias("impl", "ar", "تنفيذ");
    alias("for", "ar", "لكل");
    alias("macro", "ar", "ماكرو");
    alias("fn", "ar", "دالة");
    alias("function", "ar", "وظيفة");
    alias("declare", "ar", "أعلن");
    alias("declare", "ar", "اعلن");
    alias("let", "ar", "متغير");
    alias("const", "ar", "ثابت");
    alias("when", "ar", "عندما");
    alias("elsewhen", "ar", "والا_عندما");
    alias("else", "ar", "والا");
    alias("else", "ar", "وإلا");
    alias("connect", "ar", "صل");
    alias("equation", "ar", "معادلة");
    alias("require", "ar", "تطلب");
    alias("process", "ar", "عملية");
    alias("rule", "ar", "قاعدة");
    alias("rules", "ar", "قواعد");
    alias("defer", "ar", "أجل");
    alias("defer", "ar", "اجل");
    alias("if", "ar", "اذا");
    alias("if", "ar", "إذا");
    alias("then", "ar", "اذن");
    alias("then", "ar", "إذن");
    alias("comptime", "ar", "وقت_الترجمة");
    alias("true", "ar", "صحيح");
    alias("false", "ar", "خطأ");
    alias("match", "ar", "طابق");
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
    alias("?", "ar", "؟");

    // Spanish (es) scoped lexicon (activated via @lang("es"))
    alias("fn", "es", "funcion");
    alias("fn", "es", "función");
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
    alias("fn", "fr", "fonction");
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
    alias("fn", "ja", "関数");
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

export fn main(): i32 {
  return 0;
}
