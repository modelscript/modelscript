// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative Full KerML + SysML v2 Language Specification for ModelScript DSL / AOT-GLR.
// Compiled via `msx build-lang languages/sysml2/sysml2.grammar.ms` -> TBLB+LEXT WASM + AOT glr-tables.ms.
import { language } from "../../dsl/language";

language sysml2 {
  lexer {
    defaultComments = 1;
    singleQuoteIdent = 1;
    blockComment("//*", "*/");
  }

  rules {
    program = seq(repeat(namespace_member), optional(expr), eof);

    // Qualified & contextual identifiers (`'...'` single-quoted names lex as ident)
    name_ident = ident;
    member_ident = choice(
      ident,
      "value", "unit", "type", "step", "item", "part", "port", "state", "action",
      "attribute", "flow", "view", "metadata", "occurrence", "event", "subject",
      "actor", "objective", "snapshot", "timeslice", "message", "rendering",
      "stakeholder", "concern", "requirement", "constraint", "connection",
      "interface", "allocation", "calc", "case", "analysis", "verification",
      "default", "ordered", "nonunique", "all", "end", "var", "from", "to", "by", "of", "in", "out",
      "done", "entry", "do", "exit", "frame", "multiplicity", "accept",
      "merge", "decide", "fork", "join", "while", "language", "locale", "parallel",
      "at", "after", "when"
    );
    rel_ident = choice(
      ident,
      "value", "unit", "step", "done", "entry", "do", "exit", "frame",
      "item", "part", "port", "state", "action", "type", "feature", "flow", "view",
      "behavior", "function", "member", "constraint", "requirement", "accept",
      "multiplicity", "predicate", "interaction", "metaclass", "while", "merge", "decide"
    );
    ctx_bare_ident = choice(ident, "value", "unit", "frame", "done", "var");
    qname = seq(optional(seq("$", "::")), name_ident, repeat(seq("::", name_ident)));
    name_pair = choice(
      seq("<", field("short_name", ctx_bare_ident), ">", optional(field("name", member_ident))),
      field("name", member_ident)
    );
    bare_name_pair = choice(
      seq("<", field("short_name", ctx_bare_ident), ">", optional(field("name", ctx_bare_ident))),
      field("name", ctx_bare_ident)
    );

    // Visibility & element prefixes (shared rules prevent helper duplication)
    visibility = choice("public", "private", "protected");
    prefix_meta = seq("#", qname);
    prefix_kw = choice(
      "abstract", "variation", "variant", "individual", "readonly",
      "derived", "end", "composite", "portion", "var", "ordered",
      "nonunique", "all", "standard", "library", "constant", "const", "ref",
      "in", "out", "inout", "return", "event", "snapshot", "timeslice", "member"
    );
    prefix_list = repeat(choice(prefix_kw, prefix_meta));
    feature_specs = repeat(choice(rel_part, multiplicity, "ordered", "nonunique"));
    value_init = seq(choice("=", ":=", seq("default", optional(choice("=", ":=")))), optional(multiplicity), field("value", expr));
    stmt_end = choice(";", seq(optional("parallel"), field("body", block_body)));

    // Annotations & documentation (block comments /* ... */ and //* ... */ are lexed as trivia)
    metadata_ann = seq(
      choice("@", "@@"),
      optional(seq(optional(name_pair), choice(":", seq("typed", "by")))),
      qname,
      optional(seq("(", optional(arg_list), ")")),
      optional(seq("about", qname, repeat(seq(".", name_ident)), repeat(seq(",", qname, repeat(seq(".", name_ident)))))),
      optional(field("body", block_body)),
      optional(";")
    );
    doc_stmt = choice(
      seq(
        choice("doc", "comment", "rep"),
        optional(name_pair),
        optional(seq("about", qname, repeat(seq(".", name_ident)), repeat(seq(",", qname, repeat(seq(".", name_ident)))))),
        optional(seq("locale", str_lit)),
        optional(seq("language", str_lit)),
        optional(";")
      ),
      seq("locale", str_lit, optional(";")),
      seq("language", str_lit, optional(";"))
    );

    // Imports & Aliases
    import_kind = choice(seq("::*", optional("::**")), seq("::**", optional("::*")));
    import_ident = choice(name_ident, "merge", "decide");
    import_stmt = seq(
      optional(visibility),
      semanticToken("keyword", "import"),
      optional("all"),
      field("target", seq(optional(seq("$", "::")), import_ident, repeat(seq("::", import_ident)))),
      optional(import_kind),
      repeat(seq("[", expr, "]")),
      optional(choice(";", field("body", block_body)))
    );
    expose_stmt = seq(
      optional(visibility),
      semanticToken("keyword", "expose"),
      optional("all"),
      field("target", qname),
      optional(import_kind),
      repeat(seq("[", expr, "]")),
      choice(";", field("body", block_body))
    );

    filter_stmt = seq("filter", expr, ";");

    alias_stmt = seq(
      optional(visibility),
      semanticToken("keyword", "alias"),
      optional(name_pair),
      semanticToken("keyword", "for"),
      field("target", qname),
      repeat(seq(".", name_ident)),
      choice(";", field("body", block_body))
    );

    // Multiplicity & specialization relationships
    mult_bound = choice("*", int_lit, name_ident);
    multiplicity = seq("[", field("lo", mult_bound), optional(seq("..", field("hi", mult_bound))), "]");

    rel_target = seq(optional("~"), optional(seq("$", "::")), rel_ident, repeat(seq(choice("::", "."), rel_ident)));
    rel_op = choice(
      ":>", ":>>", "::>", ":", "~", "=>",
      "specializes", "subsets", "redefines", "references", "conjugates",
      "chains", "unions", "intersects", "differences", "featuring", "crosses",
      seq("disjoint", "from"), seq("inverse", "of"),
      seq("typed", "by"), seq("defined", "by"), seq("featured", "by")
    );
    rel_part = seq(
      field("op", rel_op),
      rel_target,
      repeat(seq(",", rel_target))
    );

    // Definition & Usage keywords (Full KerML + SysML v2)
    kerml_def_kw = choice(
      "type", "classifier", "subclassifier", "datatype", "class", "struct", seq("assoc", optional("struct")),
      "behavior", "function", "predicate", "interaction", "metaclass",
      "disjoint", "disjoining", "specialization", "subclassification", "subsetting",
      "redefinition", "conjugation", "multiplicity",
      "chaining", "unioning", "intersecting", "differencing", "inverting", "featuring"
    );
    sysml_def_kw = choice(
      "part", "item", "attribute", "port", "connection", "interface",
      "allocation", "action", "state", "constraint", "requirement",
      "calc", "case", "analysis", "verification", "concern",
      "stakeholder", "occurrence", "enum", "metadata", "view",
      "viewpoint", "rendering", "flow", "message", "succession",
      "binding", "connector", seq("use", "case")
    );
    kerml_usage_kw = choice("feature", "step", "expr", "bool", "inv", "return");
    sysml_usage_kw = choice(
      "part", "item", "attribute", "port", "connection", "interface",
      "allocation", "action", "state", "constraint",
      "requirement", "calc", "case", "analysis", "verification",
      "concern", "stakeholder", "occurrence",
      "enum", "metadata", "view", "viewpoint", "rendering",
      "succession", "binding", "connector",
      "subject", "actor", "objective",
      "decide", "merge", "fork", "join", "done",
      seq("use", "case")
    );

    // Packages & Namespaces (visibility factored at vis_decl)
    package_decl = seq(
      prefix_list,
      field("kind_kw", choice(semanticToken("keyword", "package"), semanticToken("keyword", "namespace"))),
      optional(name_pair),
      stmt_end
    );

    // Unified SysML v2 + KerML Definitions (`part def Foo :> Bar { ... }` & `classifier Foo;`)
    def_decl = seq(
      prefix_list,
      choice(
        seq(field("kind_kw", sysml_def_kw), semanticToken("keyword", "def")),
        seq(field("kind_kw", kerml_def_kw), optional(semanticToken("keyword", "def"))),
        semanticToken("keyword", "def")
      ),
      optional("all"),
      optional(name_pair),
      feature_specs,
      optional(value_init),
      stmt_end
    );

    // Special SysML v2 relationship / behavioral / verification statements
    dependency_stmt = seq(
      prefix_list,
      "dependency",
      optional(choice(seq(name_pair, "from"), "from")),
      field("source", qname),
      repeat(seq(",", qname)),
      "to",
      field("target", qname),
      repeat(seq(",", qname)),
      stmt_end
    );
    connect_end = seq(
      optional(multiplicity),
      optional(seq(name_ident, choice("::>", ":>>", ":>", ":", "references"))),
      field("source", expr)
    );
    connect_tgt_end = seq(
      optional(multiplicity),
      optional(seq(name_ident, choice("::>", ":>>", ":>", ":", "references"))),
      field("target", expr)
    );
    connect_tuple = seq("(", connect_end, repeat(seq(",", connect_end)), ")");
    connect_stmt = seq(
      prefix_list,
      "connect",
      choice(
        seq(connect_end, "to", connect_tgt_end),
        connect_tuple
      ),
      stmt_end
    );
    connector_stmt = seq(
      prefix_list,
      "connector",
      optional("all"),
      choice(
        seq(connect_end, "to", connect_tgt_end),
        seq(optional(name_pair), feature_specs, connect_tuple)
      ),
      stmt_end
    );
    interface_stmt = seq(
      prefix_list,
      "interface",
      choice(
        seq(connect_end, "to", connect_tgt_end),
        connect_tuple
      ),
      stmt_end
    );
    payload_spec = seq(optional(multiplicity), optional(name_pair), feature_specs, optional(value_init));
    flow_stmt = seq(
      prefix_list,
      choice("flow", seq("succession", "flow"), "message"),
      choice(
        seq(connect_end, "to", connect_tgt_end),
        seq(
          optional(name_pair),
          feature_specs,
          optional(value_init),
          optional(seq("of", payload_spec)),
          optional(seq("from", connect_end, "to", connect_tgt_end))
        )
      ),
      stmt_end
    );
    event_stmt = seq(
      "event",
      field("name", seq(
        optional(seq("$", "::")),
        name_ident,
        choice(
          seq("::", name_ident, repeat(seq("::", name_ident)), repeat(seq(".", member_ident))),
          seq(".", member_ident, repeat(seq(".", member_ident)))
        )
      )),
      feature_specs,
      usage_clauses,
      optional(value_init),
      stmt_end
    );
    allocate_stmt = seq(
      prefix_list,
      "allocate",
      choice(seq(connect_end, "to", connect_tgt_end), connect_tuple),
      stmt_end
    );
    bind_stmt = seq("bind", optional(multiplicity), field("source", expr), "=", optional(multiplicity), field("target", expr), stmt_end);
    binding_stmt = seq(
      prefix_list,
      "binding",
      optional("all"),
      optional(multiplicity),
      field("source", expr),
      "=",
      optional(multiplicity),
      field("target", expr),
      stmt_end
    );
    target_ref = choice(
      "done",
      seq(
        optional(multiplicity),
        choice(seq(import_ident, repeat(seq("::", import_ident))), "value", "frame", "unit", "entry", "do", "exit", "accept"),
        repeat(seq(".", member_ident))
      )
    );
    succession_stmt = seq(
      "succession",
      optional("all"),
      multiplicity,
      field("source", expr),
      usage_clauses,
      stmt_end
    );
    assign_part = seq("assign", field("lhs", seq(member_ident, repeat(seq(".", member_ident)))), choice(":=", "="), field("rhs", expr));
    assign_stmt = seq(assign_part, ";");
    first_stmt = seq(
      "first",
      optional(multiplicity),
      field("name", expr),
      optional(seq(
        optional(seq("if", field("guard", expr))),
        "then",
        field("target", target_ref)
      )),
      stmt_end
    );
    accept_spec = seq(
      choice(
        seq(choice("at", "after", "when"), expr),
        seq(optional(name_pair), feature_specs, optional(seq(choice("at", "after", "when"), expr)))
      ),
      optional(seq("via", expr))
    );
    send_part = seq(
      "send",
      choice(
        seq("via", expr, optional(seq("to", expr))),
        seq("to", expr),
        seq(expr, optional(seq("via", expr)), optional(seq("to", expr)))
      )
    );
    accept_stmt = seq(
      prefix_list,
      "accept",
      accept_spec,
      optional(seq("if", field("guard", expr))),
      optional(seq("do", field("value", choice(send_part, assign_part, seq(optional("action"), optional(name_pair), feature_specs))))),
      optional(seq("then", field("target", target_ref))),
      stmt_end
    );
    send_stmt = seq(
      prefix_list,
      choice(
        seq("send", field("body", block_body)),
        seq(send_part, stmt_end)
      )
    );
    terminate_stmt = seq(
      prefix_list,
      "terminate",
      optional(expr),
      stmt_end
    );
    action_node_stmt = seq(
      prefix_list,
      "action",
      optional(name_pair),
      choice(
        seq("accept", accept_spec, optional(seq("if", field("guard", expr))), optional(seq("do", field("value", choice(send_part, assign_part, seq(optional("action"), optional(name_pair), feature_specs))))), optional(seq("then", field("target", target_ref))), stmt_end),
        seq("send", field("body", block_body)),
        seq(send_part, stmt_end),
        seq("terminate", optional(expr), stmt_end)
      )
    );
    state_subaction_stmt = seq(
      choice("entry", "do", "exit"),
      choice(
        seq(send_part, stmt_end),
        seq("accept", accept_spec, stmt_end),
        assign_stmt,
        seq(optional("action"), optional(name_pair), feature_specs, optional(value_init), stmt_end)
      )
    );
    transition_stmt = seq(
      "transition",
      optional(bare_name_pair),
      optional(seq("first", field("source", expr))),
      optional(seq("accept", accept_spec)),
      optional(seq("if", field("guard", expr))),
      optional(seq("do", field("value", choice(send_part, assign_part, seq(optional("action"), optional(name_pair), feature_specs))))),
      optional(seq("then", field("target", target_ref))),
      stmt_end
    );
    satisfy_verify_stmt = seq(
      optional("not"),
      field("kind_kw", choice("satisfy", "verify")),
      optional("requirement"),
      optional(choice(
        seq("<", field("short_name", ctx_bare_ident), ">", optional(field("source", member_ident))),
        field("source", seq(qname, repeat(seq(".", name_ident))))
      )),
      feature_specs,
      optional(seq("by", field("target", expr))),
      stmt_end
    );
    constraint_assert_stmt = seq(
      field("kind_kw", choice("assert", "require", "assume")),
      optional("not"),
      choice(
        seq(repeat(prefix_meta), optional("constraint"), optional(name_pair), feature_specs, optional(seq("=", field("value", expr))), stmt_end),
        satisfy_verify_stmt,
        seq(field("value", expr), ";")
      )
    );
    delegate_stmt = seq(
      prefix_list,
      field("kind_kw", choice("perform", "exhibit", "include", "frame", "render")),
      optional(choice("action", "state", "concern", "rendering", seq("use", "case"))),
      optional(field("name", seq(qname, repeat(seq(".", name_ident))))),
      feature_specs,
      optional(value_init),
      stmt_end
    );

    // Clause suffixes for other behavioral/flow usages
    usage_clause = choice(
      seq("about", qname, repeat(seq(".", name_ident)), repeat(seq(",", qname, repeat(seq(".", name_ident))))),
      seq("of", optional(multiplicity), expr),
      seq("from", connect_end, "to", connect_tgt_end),
      seq("by", field("target", expr)),
      seq("via", expr),
      seq("if", field("guard", expr)),
      seq("do", expr),
      seq("first", optional(multiplicity), field("source", expr)),
      seq("then", field("target", target_ref)),
      seq("connect", choice(connect_tuple, seq(connect_end, "to", connect_tgt_end))),
      seq("bind", optional(multiplicity), field("source", expr), "=", optional(multiplicity), field("target", expr)),
      seq("allocate", choice(connect_tuple, seq(connect_end, optional(seq("to", connect_tgt_end)))))
    );
    usage_clauses = repeat(usage_clause);

    // SysML v2 / KerML Usages & Behavioral statements
    usage_decl = seq(
      prefix_list,
      optional(seq("end", optional(bare_name_pair), feature_specs, prefix_list)),
      field("kind_kw", choice(kerml_usage_kw, sysml_usage_kw)),
      optional("all"),
      optional(multiplicity),
      optional(name_pair),
      feature_specs,
      usage_clauses,
      optional(value_init),
      choice(stmt_end, assign_stmt, seq("while", field("guard", expr), field("body", block_body), optional(seq("until", expr, ";"))))
    );

    // Control flow statements inside actions/calcs
    ctrl_stmt = choice(
      seq("if", field("guard", expr), field("body", block_body), optional(seq("else", choice(ctrl_stmt, field("body", block_body))))),
      seq("if", field("guard", expr), "then", field("target", target_ref), stmt_end),
      seq("else", field("target", target_ref), stmt_end),
      seq("while", field("guard", expr), field("body", block_body), optional(seq("until", expr, ";"))),
      seq("loop", optional(seq("action", optional(name_pair))), field("body", block_body), optional(seq("until", expr, ";"))),
      seq("for", bare_name_pair, feature_specs, "in", field("guard", expr), field("body", block_body)),
      seq(field("lhs", seq(name_ident, repeat(seq(".", name_ident)))), choice("=", ":="), field("rhs", expr), ";")
    );

    // Bare shorthand feature (`x : Real = 1.0;` or `end [*] ref cause: Situation;` or `low;`)
    end_ref_stmt = seq(
      "end",
      multiplicity,
      repeat1(prefix_kw),
      optional(bare_name_pair),
      feature_specs,
      optional(value_init),
      stmt_end
    );
    bare_feature = seq(
      prefix_list,
      optional(bare_name_pair),
      feature_specs,
      optional(value_init),
      stmt_end
    );

    // Disjoint / Subset / Specialization / Conjugation / Inverting / Featuring standalone statements
    rel_stmt = choice(
      seq(optional(seq("disjoining", optional(name_pair))), "disjoint", rel_target, "from", rel_target, stmt_end),
      seq(optional(seq("specialization", optional(name_pair))), choice("subclassifier", "subtype", "subset", "redefinition", "typing"), rel_target, rel_part, repeat(rel_part), stmt_end),
      seq(optional(seq("conjugation", optional(name_pair))), "conjugate", rel_target, choice("conjugates", "~"), rel_target, stmt_end),
      seq(optional(seq("inverting", optional(name_pair))), "inverse", rel_target, "of", rel_target, stmt_end),
      seq("featuring", optional(name_pair), "of", rel_target, "by", rel_target, stmt_end)
    );

    block_body = seq("{", repeat(namespace_member), optional(expr), "}");

    vis_decl = choice(
      package_decl,
      def_decl,
      dependency_stmt,
      event_stmt,
      connect_stmt,
      connector_stmt,
      interface_stmt,
      flow_stmt,
      allocate_stmt,
      bind_stmt,
      binding_stmt,
      succession_stmt,
      assign_stmt,
      first_stmt,
      accept_stmt,
      send_stmt,
      terminate_stmt,
      action_node_stmt,
      state_subaction_stmt,
      transition_stmt,
      satisfy_verify_stmt,
      constraint_assert_stmt,
      delegate_stmt,
      end_ref_stmt,
      usage_decl,
      bare_feature
    );

    namespace_member = choice(
      metadata_ann,
      doc_stmt,
      import_stmt,
      expose_stmt,
      alias_stmt,
      filter_stmt,
      rel_stmt,
      seq("then", "done", ";"),
      seq(optional("then"), optional(visibility), vis_decl),
      seq(optional("then"), ctrl_stmt),
      seq(expr, ";")
    );

    // Expressions with SysML v2 / KerML precedence
    call_arg = seq(expr, optional(seq("=", expr)));
    arg_list = seq(call_arg, repeat(seq(",", call_arg)));
    unit_ref = seq("[", field("unit", expr), "]");

    primary_expr = choice(
      int_lit,
      float_lit,
      str_lit,
      "true",
      "false",
      "null",
      "value",
      "frame",
      "unit",
      "done",
      "entry",
      "do",
      "exit",
      "accept",
      "timeslice",
      seq(choice("merge", "decide"), "::", name_ident, repeat(seq("::", name_ident))),
      seq("at", "(", optional(arg_list), ")"),
      seq(choice("@", "@@"), qname),
      seq("new", qname, optional(seq("(", optional(arg_list), ")"))),
      seq(qname, optional(seq("(", optional(arg_list), ")"))),
      seq("(", choice("as", "meta", "istype", "hastype"), qname, ")"),
      seq("(", optional(arg_list), ")"),
      seq("[", optional(arg_list), "]"),
      block_body
    );

    postfix_expr = seq(
      primary_expr,
      repeat(choice(
        seq(".", member_ident),
        seq(".", "[", arg_list, "]"),
        seq(".", optional("?"), block_body),
        seq("#", "(", arg_list, ")"),
        seq("->", member_ident, optional(choice(seq("(", optional(arg_list), ")"), block_body, str_lit, qname))),
        seq("(", optional(arg_list), ")"),
        unit_ref
      ))
    );

    unary_expr = choice(
      seq(choice("-", "+", "!", "not", "~", "all"), unary_expr),
      postfix_expr
    );

    pow_expr = prec(13, seq(unary_expr, repeat(seq(choice("**", "^"), unary_expr))));
    mul_expr = prec(12, seq(pow_expr, repeat(seq(choice("*", "/", "%"), pow_expr))));
    add_expr = prec(11, seq(mul_expr, repeat(seq(choice("+", "-"), mul_expr))));
    range_expr = prec(10, seq(add_expr, optional(seq("..", add_expr))));
    rel_expr = prec(9, seq(range_expr, repeat(seq(choice("<", "<=", ">", ">="), range_expr))));
    cast_expr = prec(8, seq(rel_expr, repeat(seq(choice("as", "meta", "istype", "hastype", "@", "@@"), rel_expr))));
    eq_expr = prec(7, seq(cast_expr, repeat(seq(choice("==", "!=", "===", "!=="), cast_expr))));
    and_expr = prec(6, seq(eq_expr, repeat(seq(choice("and", "&"), eq_expr))));
    xor_expr = prec(5, seq(and_expr, repeat(seq("xor", and_expr))));
    or_expr = prec(4, seq(xor_expr, repeat(seq(choice("or", "|"), xor_expr))));
    implies_expr = prec(3, seq(or_expr, repeat(seq("implies", or_expr))));
    coalesce_expr = prec(2, seq(implies_expr, repeat(seq("??", implies_expr))));
    cond_expr = prec(1, choice(
      seq("if", coalesce_expr, "?", coalesce_expr, "else", cond_expr),
      coalesce_expr
    ));

    expr = cond_expr;
  }
}

export function main(): i32 {
  return 0;
}
