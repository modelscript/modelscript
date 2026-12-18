// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative Modelica 3.x Grammar for ModelScript DSL / GLR.
// Guided by the legacy TypeScript Modelica specification (`languages/modelica/src/language.ts`).
// Compiled via `msx build-lang languages/modelica/modelica.grammar.ms` -> TBLB+LEXT WASM.
import { language } from "../../dsl/language";

language modelica {
  rules {
    // A.2.1 Stored Definition & Within
    program = seq(repeat(choice(within_clause, top_class)), eof);
    top_class = seq(optional(semanticToken("keyword", "final")), class_definition, ";");
    within_clause = seq(semanticToken("keyword", "within"), optional(name), ";");

    // Names & Identifiers (MLS A.2.7)
    quoted_op = seq("'", choice("+", "-", "*", "/", "^", ".+", ".-", ".*", "./", ".^", "==", "<>", "<", "<=", ">", ">=", ident), "'");
    class_ident = choice(prec(1, ident), quoted_op);
    name = choice(
      class_ident,
      seq(".", class_ident),
      seq(name, ".", class_ident)
    );
    type_specifier = choice(
      seq(".", class_ident, repeat1(seq(".", class_ident))),
      seq(".", class_ident),
      seq(class_ident, repeat1(seq(".", class_ident))),
      class_ident
    );

    // A.2.2 Class Definition
    class_definition = seq(
      optional(semanticToken("keyword", "encapsulated")),
      class_prefixes,
      class_specifier
    );

    class_kind = choice(
      "class", "model", "block", "type", "package", "record",
      "connector", "function",
      seq("expandable", "connector"),
      seq(choice("pure", "impure"), "function"),
      seq("operator", optional(choice("record", "function")))
    );

    class_prefixes = seq(optional(semanticToken("keyword", "partial")), semanticToken("keyword", class_kind));

    class_specifier = choice(long_class_specifier, short_class_specifier, der_class_specifier);

    long_class_specifier = choice(
      seq(
        semanticToken("keyword", "extends"),
        semanticToken("class", field("name", class_ident)),
        optional(class_modification),
        optional(description_string),
        composition,
        semanticToken("keyword", "end"),
        optional(semanticToken("class", class_ident))
      ),
      seq(
        semanticToken("class", field("name", class_ident)),
        optional(class_modification),
        optional(description_string),
        composition,
        semanticToken("keyword", "end"),
        optional(semanticToken("class", class_ident))
      )
    );

    short_class_specifier = seq(
      semanticToken("class", class_ident),
      "=",
      choice(
        seq(
          type_prefix,
          type_specifier,
          optional(array_subscripts),
          optional(class_modification),
          description
        ),
        seq(
          type_specifier,
          optional(array_subscripts),
          optional(class_modification),
          description
        ),
        seq(
          semanticToken("keyword", "enumeration"),
          "(",
          choice(optional(enum_list), ":"),
          ")",
          description
        )
      )
    );

    der_class_specifier = seq(
      semanticToken("class", class_ident),
      "=",
      semanticToken("keyword", "der"),
      "(",
      type_specifier,
      ",",
      ident,
      repeat(seq(",", ident)),
      ")",
      description
    );

    enum_list = seq(enumeration_literal, repeat(seq(",", enumeration_literal)));
    enumeration_literal = seq(semanticToken("enumMember", field("name", ident)), description);

    composition = seq(
      element_list,
      repeat(comp_section),
      optional(external_tail)
    );

    comp_section = choice(
      seq(semanticToken("keyword", "public"), element_list),
      seq(semanticToken("keyword", "protected"), element_list),
      equation_section,
      algorithm_section
    );

    external_tail = seq(
      external_clause,
      ";",
      optional(seq(annotation_clause, ";"))
    );

    external_clause = seq(
      semanticToken("keyword", "external"),
      optional(str_lit),
      optional(external_function_call),
      optional(annotation_clause)
    );

    external_function_call = choice(
      seq(
        component_reference,
        "=",
        semanticToken("function", ident),
        "(",
        optional(expression_list),
        ")"
      ),
      seq(
        semanticToken("function", ident),
        "(",
        optional(expression_list),
        ")"
      )
    );

    element_list = repeat(seq(choice(element, annotation_clause), ";"));

    elem_prefix = choice("redeclare", "final", "inner", "outer");

    element = choice(
      import_clause,
      extends_clause,
      seq(
        repeat(semanticToken("keyword", elem_prefix)),
        optional(semanticToken("keyword", "replaceable")),
        choice(class_definition, component_clause),
        optional(seq(constraining_clause, description))
      )
    );

    import_clause = seq(
      semanticToken("keyword", "import"),
      choice(
        prec(2, seq(semanticToken("namespace", ident), "=", semanticToken("namespace", name))),
        seq(semanticToken("namespace", name), optional(import_suffix))
      ),
      description
    );

    import_suffix = choice(
      ".*",
      seq(".", choice("*", seq("{", import_list, "}")))
    );

    import_list = seq(ident, repeat(seq(",", ident)));

    // A.2.3 Extends & Constrainedby
    extends_clause = seq(
      semanticToken("keyword", "extends"),
      field("type", type_specifier),
      optional(class_or_inh_modification),
      optional(annotation_clause)
    );

    constraining_clause = seq(
      semanticToken("keyword", choice("constrainedby", "extends")),
      type_specifier,
      optional(class_modification)
    );

    class_or_inh_modification = seq("(", optional(arg_or_inh_list), ")");
    arg_or_inh_list = seq(arg_or_inh, repeat(seq(",", arg_or_inh)));
    arg_or_inh = choice(argument, inheritance_modification);
    inheritance_modification = seq(semanticToken("keyword", "break"), choice(connect_equation, ident));

    // A.2.4 Component Clause
    component_clause = choice(
      seq(
        type_prefix,
        field("type", type_specifier),
        optional(array_subscripts),
        component_list
      ),
      seq(
        field("type", type_specifier),
        optional(array_subscripts),
        component_list
      )
    );

    flow_stream = choice("flow", "stream");
    var_prefix = choice("discrete", "parameter", "constant");
    dir_prefix = choice("input", "output");

    type_prefix = choice(
      seq(semanticToken("keyword", flow_stream), optional(semanticToken("keyword", var_prefix)), optional(semanticToken("keyword", dir_prefix))),
      seq(semanticToken("keyword", var_prefix), optional(semanticToken("keyword", dir_prefix))),
      semanticToken("keyword", dir_prefix)
    );

    component_list = seq(component_declaration, repeat(seq(",", component_declaration)));
    component_declaration = seq(declaration, optional(condition_attribute), description);
    condition_attribute = seq(semanticToken("keyword", "if"), field("cond", expression));

    declaration = seq(
      semanticToken("property", field("name", ident)),
      optional(array_subscripts),
      optional(modification)
    );

    // A.2.5 Modification
    modification = choice(
      seq(class_modification, optional(seq("=", modification_expression))),
      seq("=", modification_expression)
    );

    modification_expression = choice(expression, semanticToken("keyword", "break"));
    class_modification = seq("(", optional(argument_list), ")");
    argument_list = seq(argument, repeat(seq(",", argument)));
    argument = choice(element_mod_or_repl, element_redeclaration);

    element_mod_or_repl = seq(
      optional(semanticToken("keyword", "each")),
      optional(semanticToken("keyword", "final")),
      choice(element_modification, element_replaceable)
    );

    element_modification = seq(name, optional(modification), optional(description_string));

    element_redeclaration = seq(
      semanticToken("keyword", "redeclare"),
      optional(semanticToken("keyword", "each")),
      optional(semanticToken("keyword", "final")),
      choice(class_definition, component_clause1, element_replaceable)
    );

    element_replaceable = seq(
      semanticToken("keyword", "replaceable"),
      choice(class_definition, component_clause1),
      optional(constraining_clause)
    );

    component_clause1 = choice(
      seq(type_prefix, field("type", type_specifier), declaration, description),
      seq(field("type", type_specifier), declaration, description)
    );

    // A.2.6 Equations & Algorithms
    equation_section = prec(2, seq(
      optional(semanticToken("keyword", "initial")),
      semanticToken("keyword", "equation"),
      repeat(seq(choice(some_equation, annotation_clause), ";"))
    ));

    algorithm_section = seq(
      optional(semanticToken("keyword", "initial")),
      semanticToken("keyword", "algorithm"),
      repeat(seq(choice(statement, annotation_clause), ";"))
    );

    some_equation = seq(
      choice(
        seq(expression, optional(seq("=", expression))),
        if_equation,
        for_equation,
        connect_equation,
        when_equation
      ),
      description
    );

    statement = seq(
      choice(
        seq(component_reference, choice(seq(":=", expression), function_call_args)),
        seq("der", "(", component_reference, ")", ":=", expression),
        seq("(", output_expression_list, ")", ":=", function_call),
        semanticToken("keyword", "break"),
        semanticToken("keyword", "return"),
        if_statement,
        for_statement,
        while_statement,
        when_statement
      ),
      description
    );

    function_call = seq(semanticToken("function", component_reference), function_call_args);

    elseif_eq_branch = prec(2, seq(semanticToken("keyword", "elseif"), expression, semanticToken("keyword", "then"), prec(2, optional(repeat1(seq(some_equation, ";"))))));
    if_equation = seq(
      semanticToken("keyword", "if"),
      expression,
      semanticToken("keyword", "then"),
      prec(2, optional(repeat1(seq(some_equation, ";")))),
      prec(2, repeat(elseif_eq_branch)),
      prec(2, optional(seq(semanticToken("keyword", "else"), prec(2, optional(repeat1(seq(some_equation, ";"))))))),
      "end",
      "if"
    );

    elseif_stmt_branch = seq(semanticToken("keyword", "elseif"), expression, semanticToken("keyword", "then"), repeat(seq(statement, ";")));
    if_statement = seq(
      semanticToken("keyword", "if"),
      expression,
      semanticToken("keyword", "then"),
      repeat(seq(statement, ";")),
      repeat(elseif_stmt_branch),
      optional(seq(semanticToken("keyword", "else"), repeat(seq(statement, ";")))),
      "end",
      "if"
    );

    for_equation = seq(
      semanticToken("keyword", "for"),
      for_indices,
      semanticToken("keyword", "loop"),
      prec(2, optional(repeat1(seq(some_equation, ";")))),
      "end",
      "for"
    );

    for_statement = seq(
      semanticToken("keyword", "for"),
      for_indices,
      semanticToken("keyword", "loop"),
      repeat(seq(statement, ";")),
      "end",
      "for"
    );

    for_indices = seq(for_index, repeat(seq(",", for_index)));
    for_index = seq(semanticToken("variable", field("name", ident)), optional(seq(semanticToken("keyword", "in"), expression)));

    while_statement = seq(
      semanticToken("keyword", "while"),
      expression,
      semanticToken("keyword", "loop"),
      repeat(seq(statement, ";")),
      "end",
      "while"
    );

    elsewhen_eq_branch = prec(2, seq(semanticToken("keyword", "elsewhen"), expression, semanticToken("keyword", "then"), prec(2, optional(repeat1(seq(some_equation, ";"))))));
    when_equation = seq(
      semanticToken("keyword", "when"),
      expression,
      semanticToken("keyword", "then"),
      prec(2, optional(repeat1(seq(some_equation, ";")))),
      prec(2, repeat(elsewhen_eq_branch)),
      "end",
      "when"
    );

    elsewhen_stmt_branch = seq(semanticToken("keyword", "elsewhen"), expression, semanticToken("keyword", "then"), repeat(seq(statement, ";")));
    when_statement = seq(
      semanticToken("keyword", "when"),
      expression,
      semanticToken("keyword", "then"),
      repeat(seq(statement, ";")),
      repeat(elsewhen_stmt_branch),
      "end",
      "when"
    );

    connect_equation = seq(
      semanticToken("keyword", "connect"),
      "(",
      component_reference,
      ",",
      component_reference,
      ")"
    );

    // A.2.7 Expressions (Precedence-guided GLR hierarchy)
    elseif_expr = seq(semanticToken("keyword", "elseif"), expression, semanticToken("keyword", "then"), expression);

    if_expression = prec(1, seq(
      semanticToken("keyword", "if"),
      expression,
      semanticToken("keyword", "then"),
      expression,
      repeat(elseif_expr),
      semanticToken("keyword", "else"),
      expression
    ));

    rel_op = choice("<", "<=", ">", ">=", "==", "<>");
    add_op = choice("+", "-", ".+", ".-");
    mul_op = choice("*", "/", ".*", "./");
    pow_op = choice("^", ".^");

    expression = choice(if_expression, simple_expression);
    simple_expression = choice(
      seq(logical_expr, ":", logical_expr, ":", logical_expr),
      seq(logical_expr, ":", logical_expr),
      logical_expr
    );
    logical_expr = choice(seq(logical_term, repeat1(seq("or", logical_term))), logical_term);
    logical_term = choice(seq(logical_factor, repeat1(seq("and", logical_factor))), logical_factor);
    logical_factor = choice(seq("not", relation), relation);
    relation = choice(seq(arithmetic_expr, rel_op, arithmetic_expr), arithmetic_expr);
    arithmetic_expr = choice(
      seq(add_op, term, repeat1(seq(add_op, term))),
      seq(add_op, term),
      seq(term, repeat1(seq(add_op, term))),
      term
    );
    term = choice(seq(factor, repeat1(seq(mul_op, factor))), factor);
    factor = choice(seq(postfix_expr, pow_op, factor), postfix_expr);
    postfix_expr = choice(seq(primary, "'"), primary);

    trailing_dot_float = choice(
      prec_dynamic(3, seq(int_lit, ".", ident, "+", int_lit)),
      prec_dynamic(3, seq(int_lit, ".", ident, "-", int_lit)),
      prec_dynamic(2, seq(int_lit, ".", ident)),
      prec(1, seq(int_lit, "."))
    );

    primary = choice(
      int_lit,
      float_lit,
      trailing_dot_float,
      str_lit,
      "false",
      "true",
      "time",
      prec(1, "end"),
      seq("der", "(", expression_list, ")"),
      seq("initial", "(", ")"),
      seq("pure", "(", optional(function_arguments), ")"),
      seq(component_reference, function_call_args),
      component_reference,
      seq("(", output_expression_list, ")", optional(choice(array_subscripts, seq(".", ident)))),
      seq("[", optional(matrix_rows), "]"),
      seq("{", optional(array_arguments), "}")
    );

    matrix_rows = seq(expression_list, repeat(seq(";", expression_list)));

    comp_ref_seg = choice(
      seq(semanticToken("property", class_ident), array_subscripts),
      semanticToken("property", class_ident)
    );
    component_reference = choice(
      seq(".", comp_ref_seg, repeat1(seq(".", comp_ref_seg))),
      seq(".", comp_ref_seg),
      seq(comp_ref_seg, repeat1(seq(".", comp_ref_seg))),
      comp_ref_seg
    );

    function_call_args = seq("(", optional(function_arguments), ")");

    function_arguments = choice(
      seq(function_partial_application, repeat(seq(",", function_argument)), optional(seq(",", named_arguments))),
      seq(expression, optional(choice(
        seq("for", for_indices),
        seq(repeat1(seq(",", function_argument)), optional(seq(",", named_arguments))),
        seq(",", named_arguments)
      ))),
      named_arguments
    );

    array_arguments = seq(
      expression,
      optional(choice(seq("for", for_indices), repeat1(seq(",", expression))))
    );

    named_arguments = seq(named_argument, repeat(seq(",", named_argument)));
    named_argument = prec(2, seq(semanticToken("property", ident), "=", field("value", function_argument)));
    function_argument = choice(function_partial_application, expression);
    function_partial_application = seq(semanticToken("keyword", "function"), type_specifier, "(", optional(named_arguments), ")");

    opt_expr = optional(expression);
    output_expression_list = seq(opt_expr, repeat(seq(",", opt_expr)));
    expression_list = seq(expression, repeat(seq(",", expression)));

    array_subscripts = seq("[", subscript, repeat(seq(",", subscript)), "]");
    subscript = choice(":", expression);

    description = seq(optional(description_string), optional(annotation_clause));
    description_string = seq(str_lit, repeat(seq("+", str_lit)));
    annotation_clause = seq(semanticToken("keyword", "annotation"), class_modification);
  }
}

export function main(): i32 {
  return 0;
}
