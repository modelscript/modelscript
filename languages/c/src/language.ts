// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  def,
  field,
  language,
  optional,
  prec,
  repeat,
  repeat1,
  semanticToken,
  seq,
  token,
} from "@modelscript/dsl";
import { cPolyglotConfig } from "./tgg/index.js";

/**
 * Precedence levels for C arithmetic, relational, logical, and bitwise operators.
 */
export const C_PREC = {
  COMMA: 1,
  ASSIGN: 2,
  CONDITIONAL: 3,
  LOGICAL_OR: 4,
  LOGICAL_AND: 5,
  BITWISE_OR: 6,
  BITWISE_XOR: 7,
  BITWISE_AND: 8,
  EQUALITY: 9,
  RELATIONAL: 10,
  SHIFT: 11,
  ADDITIVE: 12,
  MULTIPLICATIVE: 13,
  UNARY: 14,
  POSTFIX: 15,
  PRIMARY: 16,
} as const;

/**
 * WebAssembly GLR Language definition for ANSI C / C99.
 */
export const cLanguage = language({
  name: "c",
  fileExtensions: [".c", ".h"],
  maturity: "beta",
  lsp: {
    fileExtensions: [".c", ".h"],
    icons: {
      light: "./assets/c/icon-light.png",
      dark: "./assets/c/icon-dark.png",
    },
  },

  polyglot: cPolyglotConfig,

  symbols: {
    FunctionDefinition: { name: "name", kind: "Function", scope: true, icon: "symbol-function" },
    StructSpecifier: { name: "name", kind: "Struct", scope: true, icon: "symbol-structure" },
    VariableDeclarator: { name: "name", kind: "Variable", scope: false, icon: "symbol-variable" },
  },

  primitives: {
    lineComment: "//",
    nestedComment: { open: "/*", close: "*/" },
  },

  reserved: {
    keyword: () =>
      [
        "auto",
        "break",
        "case",
        "const",
        "continue",
        "default",
        "do",
        "else",
        "enum",
        "extern",
        "for",
        "goto",
        "if",
        "inline",
        "register",
        "restrict",
        "return",
        "sizeof",
        "static",
        "struct",
        "switch",
        "typedef",
        "union",
        "volatile",
        "while",
        "_Atomic",
        "_Noreturn",
        "FIRST_STEP",
        "DT",
        "TIME",
      ].map((k) => token(k)),

    type: () =>
      [
        "void",
        "char",
        "short",
        "int",
        "long",
        "float",
        "double",
        "signed",
        "unsigned",
        "_Bool",
        "_Complex",
        "_Imaginary",
        "bool",
        "size_t",
        "uint8_t",
        "uint16_t",
        "uint32_t",
        "uint64_t",
        "int8_t",
        "int16_t",
        "int32_t",
        "int64_t",
        "float32_t",
        "float64_t",
      ].map((t) => token(t)),

    operator: () =>
      [
        "+",
        "-",
        "*",
        "/",
        "%",
        "++",
        "--",
        "==",
        "!=",
        "<",
        ">",
        "<=",
        ">=",
        "&&",
        "||",
        "!",
        "&",
        "|",
        "^",
        "~",
        "<<",
        ">>",
        "=",
        "+=",
        "-=",
        "*=",
        "/=",
        "%=",
        "<<=",
        ">>=",
        "&=",
        "^=",
        "|=",
        "->",
      ].map((o) => token(o)),
  },

  conflicts: ($) => [
    [$["FunctionDeclarator"]!, $["CallExpression"]!],
    [$["TypeSpecifier"]!, $["IDENTIFIER"]!],
    [$["VariableDeclarator"]!, $["ArrayDeclarator"]!],
    [$["Declaration"]!, $["ExpressionStatement"]!],
    [$["Declaration"]!, $["Statement"]!],
    [$["UnaryExpression"]!, $["PostfixExpression"]!],
    [
      $["AssignmentExpression"]!,
      $["BinaryExpression"]!,
      $["ConditionalExpression"]!,
      $["UnaryExpression"]!,
      $["PostfixExpression"]!,
      $["PrimaryExpression"]!,
    ],
    [$["_PointerPrefix"]!, $["IDENTIFIER"]!],
    [$["_PointerPrefix"]!, $["AbstractDeclarator"]!],
    [$["Declarator"]!, $["AbstractDeclarator"]!],
    [$["_DeclSpecifiers"]!, $["IDENTIFIER"]!],
    [$["_DeclSpecifiers"]!, $["TypeQualifier"]!],
    [$["TypedefName"]!, $["PrimaryExpression"]!],
    [$["CastExpression"]!, $["PrimaryExpression"]!],
    [$["CompoundLiteral"]!, $["PrimaryExpression"]!],
    [$["LabeledStatement"]!, $["PrimaryExpression"]!],
    [$["_OptionalElse"]!],
  ],

  extras: () => [
    /[ \t\r\n]+/,
    semanticToken("comment", /\/\/[^\n]*/),
    semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  ],

  rules: {
    SourceFile: ($) => repeat(choice($["FunctionDefinition"]!, $["Declaration"]!, $["Statement"]!)),

    // ── Declarations & Types ─────────────────────────────────────────────────

    Declaration: ($) =>
      seq(
        $["_DeclSpecifiers"]!,
        field("type", $["TypeSpecifier"]!),
        repeat(choice($["TypeQualifier"]!, $["AttributeSpecifier"]!)),
        optional(field("declarators", $["InitDeclaratorList"]!)),
        ";",
      ),

    _DeclSpecifiers: ($) =>
      repeat(
        choice(
          field("storage", $["StorageClassSpecifier"]!),
          $["TypeQualifier"]!,
          $["FunctionSpecifier"]!,
          $["AttributeSpecifier"]!,
        ),
      ),

    AttributeSpecifier: ($) =>
      seq(semanticToken("macro", "__attribute__"), "(", "(", repeat($["_AttributeToken"]!), ")", ")"),

    _AttributeToken: ($) =>
      choice(
        $["IDENTIFIER"]!,
        $["NUMBER"]!,
        $["STRING_LITERAL"]!,
        $["CHAR_LITERAL"]!,
        ",",
        ":",
        "=",
        ".",
        "->",
        "+",
        "-",
        "*",
        "/",
        seq("(", repeat($["_AttributeToken"]!), ")"),
        seq("[", repeat($["_AttributeToken"]!), "]"),
      ),

    StorageClassSpecifier: () => semanticToken("keyword", choice("typedef", "extern", "static", "auto", "register")),

    TypeQualifier: () => semanticToken("keyword", choice("const", "volatile", "restrict", "_Atomic")),

    FunctionSpecifier: () => semanticToken("keyword", choice("inline", "_Noreturn")),

    AtomicTypeSpecifier: ($) => seq(semanticToken("keyword", "_Atomic"), "(", field("type", $["TypeName"]!), ")"),

    TypeSpecifier: ($) =>
      choice(
        $["PrimitiveType"]!,
        $["AtomicTypeSpecifier"]!,
        $["StructSpecifier"]!,
        $["UnionSpecifier"]!,
        $["EnumSpecifier"]!,
        $["TypedefName"]!,
      ),

    PrimitiveType: () =>
      semanticToken(
        "type",
        choice(
          "void",
          "char",
          "short",
          "int",
          "long",
          "float",
          "double",
          "signed",
          "unsigned",
          "_Bool",
          "_Complex",
          "_Imaginary",
          "bool",
          "size_t",
          "uint8_t",
          "uint16_t",
          "uint32_t",
          "uint64_t",
          "int8_t",
          "int16_t",
          "int32_t",
          "int64_t",
          "float32_t",
          "float64_t",
          seq("unsigned", choice("char", "short", "int", "long")),
          seq("signed", choice("char", "short", "int", "long")),
          seq("long", "long"),
          seq("unsigned", "long", "long"),
          seq("long", "double"),
        ),
      ),

    TypedefName: ($) => field("name", semanticToken("type", $["IDENTIFIER"]!)),

    TypeName: ($) =>
      seq(
        repeat($["TypeQualifier"]!),
        field("type", $["TypeSpecifier"]!),
        repeat($["TypeQualifier"]!),
        optional(field("declarator", $["AbstractDeclarator"]!)),
      ),

    AbstractDeclarator: ($) =>
      choice(
        seq(
          repeat1(seq("*", repeat($["TypeQualifier"]!))),
          optional(
            choice(repeat1(seq("[", optional($["Expression"]!), "]")), seq("(", optional($["ParameterList"]!), ")")),
          ),
        ),
        repeat1(seq("[", optional($["Expression"]!), "]")),
        seq("(", repeat1(seq("*", repeat($["TypeQualifier"]!))), ")", "(", optional($["ParameterList"]!), ")"),
      ),

    StructSpecifier: ($) =>
      def({
        syntax: seq(
          semanticToken("keyword", "struct"),
          choice(
            seq(
              field("name", semanticToken("class", $["IDENTIFIER"]!, ["declaration"])),
              optional(field("body", $["StructDeclarationList"]!)),
            ),
            field("body", $["StructDeclarationList"]!),
          ),
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Struct",
          name: self["name"] ?? "anonymous_struct",
        }),
      }),

    UnionSpecifier: ($) =>
      seq(
        semanticToken("keyword", "union"),
        choice(
          seq(
            field("name", semanticToken("class", $["IDENTIFIER"]!, ["declaration"])),
            optional(field("body", $["StructDeclarationList"]!)),
          ),
          field("body", $["StructDeclarationList"]!),
        ),
      ),

    StructDeclarationList: ($) => seq("{", repeat($["StructFieldDeclaration"]!), "}"),

    StructFieldDeclaration: ($) =>
      seq(
        repeat($["TypeQualifier"]!),
        field("type", $["TypeSpecifier"]!),
        repeat($["TypeQualifier"]!),
        field("declarators", $["StructDeclaratorList"]!),
        ";",
      ),

    StructDeclaratorList: ($) => seq($["StructDeclarator"]!, repeat(seq(",", $["StructDeclarator"]!))),

    StructDeclarator: ($) =>
      choice(
        seq($["Declarator"]!, optional(seq(":", field("bitWidth", $["Expression"]!)))),
        seq(":", field("bitWidth", $["Expression"]!)),
      ),

    EnumSpecifier: ($) =>
      seq(
        semanticToken("keyword", "enum"),
        choice(
          seq(
            field("name", semanticToken("type", $["IDENTIFIER"]!, ["declaration"])),
            optional(field("body", $["EnumeratorList"]!)),
          ),
          field("body", $["EnumeratorList"]!),
        ),
      ),

    EnumeratorList: ($) => seq("{", $["Enumerator"]!, repeat(seq(",", $["Enumerator"]!)), optional(","), "}"),

    Enumerator: ($) =>
      seq(
        field("name", semanticToken("enumMember", $["IDENTIFIER"]!, ["declaration"])),
        optional(seq(semanticToken("operator", "="), field("value", $["Expression"]!))),
      ),

    InitDeclaratorList: ($) => seq($["InitDeclarator"]!, repeat(seq(",", $["InitDeclarator"]!))),

    InitDeclarator: ($) =>
      seq(
        field("declarator", $["Declarator"]!),
        repeat($["AttributeSpecifier"]!),
        optional(
          seq(semanticToken("operator", "="), field("initializer", choice($["InitializerList"]!, $["Expression"]!))),
        ),
      ),

    InitializerList: ($) =>
      seq(
        "{",
        optional(
          seq(
            choice($["DesignatedInitializer"]!, $["InitializerList"]!, $["Expression"]!),
            repeat(seq(",", choice($["DesignatedInitializer"]!, $["InitializerList"]!, $["Expression"]!))),
            optional(","),
          ),
        ),
        "}",
      ),

    Designator: ($) =>
      choice(
        seq(".", field("field", semanticToken("property", $["IDENTIFIER"]!))),
        seq("[", field("index", $["Expression"]!), "]"),
      ),

    DesignatedInitializer: ($) =>
      seq(
        repeat1($["Designator"]!),
        semanticToken("operator", "="),
        field("value", choice($["InitializerList"]!, $["Expression"]!)),
      ),

    Declarator: ($) =>
      seq(
        $["_PointerPrefix"]!,
        choice(
          $["FunctionPointerDeclarator"]!,
          $["FunctionDeclarator"]!,
          $["ArrayDeclarator"]!,
          $["VariableDeclarator"]!,
        ),
      ),

    _PointerPrefix: ($) => repeat(seq("*", repeat($["TypeQualifier"]!))),

    VariableDeclarator: ($) => field("name", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),

    ArrayDeclarator: ($) =>
      seq(
        field("name", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
        repeat1(seq("[", optional(field("size", $["Expression"]!)), "]")),
      ),

    FunctionDeclarator: ($) =>
      seq(
        field("name", semanticToken("function", $["IDENTIFIER"]!, ["declaration"])),
        "(",
        optional(field("parameters", $["ParameterList"]!)),
        ")",
      ),

    FunctionPointerDeclarator: ($) =>
      seq(
        "(",
        repeat1(seq("*", repeat($["TypeQualifier"]!))),
        optional(field("name", semanticToken("function", $["IDENTIFIER"]!, ["declaration"]))),
        ")",
        "(",
        optional(field("parameters", $["ParameterList"]!)),
        ")",
      ),

    ParameterList: ($) =>
      choice(
        seq($["ParameterDeclaration"]!, repeat(seq(",", $["ParameterDeclaration"]!)), optional(seq(",", "..."))),
        "...",
      ),

    ParameterDeclaration: ($) =>
      seq(
        repeat($["TypeQualifier"]!),
        field("type", $["TypeSpecifier"]!),
        repeat($["TypeQualifier"]!),
        optional(choice(field("declarator", $["Declarator"]!), field("abstractDeclarator", $["AbstractDeclarator"]!))),
      ),

    // ── Functions ────────────────────────────────────────────────────────────

    FunctionDefinition: ($) =>
      def({
        syntax: seq(
          $["_DeclSpecifiers"]!,
          field("returnType", $["TypeSpecifier"]!),
          repeat(choice($["TypeQualifier"]!, $["AttributeSpecifier"]!)),
          $["_PointerPrefix"]!,
          field("declarator", $["FunctionDeclarator"]!),
          field("body", $["CompoundStatement"]!),
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Function",
          name: self["declarator"] ?? "",
        }),
      }),

    // ── Statements ───────────────────────────────────────────────────────────

    Statement: ($) =>
      choice(
        $["CompoundStatement"]!,
        $["ExpressionStatement"]!,
        $["IfStatement"]!,
        $["SwitchStatement"]!,
        $["CaseClause"]!,
        $["DefaultClause"]!,
        $["LabeledStatement"]!,
        $["WhileStatement"]!,
        $["DoWhileStatement"]!,
        $["ForStatement"]!,
        $["GotoStatement"]!,
        $["ReturnStatement"]!,
        $["BreakStatement"]!,
        $["ContinueStatement"]!,
      ),

    CompoundStatement: ($) => seq("{", repeat(choice($["Declaration"]!, $["Statement"]!)), "}"),

    ExpressionStatement: ($) => seq(optional(field("expr", $["Expression"]!)), ";"),

    IfStatement: ($) =>
      prec.right(
        seq(
          semanticToken("keyword", "if"),
          "(",
          field("condition", $["Expression"]!),
          ")",
          field("consequence", $["Statement"]!),
          $["_OptionalElse"]!,
        ),
      ),

    _OptionalElse: ($) => optional(seq(semanticToken("keyword", "else"), field("alternative", $["Statement"]!))),

    SwitchStatement: ($) =>
      seq(
        semanticToken("keyword", "switch"),
        "(",
        field("condition", $["Expression"]!),
        ")",
        field("body", $["Statement"]!),
      ),

    CaseClause: ($) => seq(semanticToken("keyword", "case"), field("value", $["Expression"]!), ":"),

    DefaultClause: () => seq(semanticToken("keyword", "default"), ":"),

    LabeledStatement: ($) => seq(field("label", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])), ":"),

    GotoStatement: ($) =>
      seq(semanticToken("keyword", "goto"), field("label", semanticToken("variable", $["IDENTIFIER"]!)), ";"),

    WhileStatement: ($) =>
      seq(
        semanticToken("keyword", "while"),
        "(",
        field("condition", $["Expression"]!),
        ")",
        field("body", $["Statement"]!),
      ),

    DoWhileStatement: ($) =>
      seq(
        semanticToken("keyword", "do"),
        field("body", $["Statement"]!),
        semanticToken("keyword", "while"),
        "(",
        field("condition", $["Expression"]!),
        ")",
        ";",
      ),

    ForStatement: ($) =>
      seq(
        semanticToken("keyword", "for"),
        "(",
        field("init", choice($["Declaration"]!, $["ExpressionStatement"]!)),
        optional(field("condition", $["Expression"]!)),
        ";",
        optional(field("step", $["Expression"]!)),
        ")",
        field("body", $["Statement"]!),
      ),

    ReturnStatement: ($) => seq(semanticToken("keyword", "return"), optional(field("value", $["Expression"]!)), ";"),

    BreakStatement: () => seq(semanticToken("keyword", "break"), ";"),

    ContinueStatement: () => seq(semanticToken("keyword", "continue"), ";"),

    // ── Expressions ──────────────────────────────────────────────────────────

    Expression: ($) =>
      choice(
        $["AssignmentExpression"]!,
        $["ConditionalExpression"]!,
        $["BinaryExpression"]!,
        $["UnaryExpression"]!,
        $["PostfixExpression"]!,
        $["PrimaryExpression"]!,
      ),

    AssignmentExpression: ($) =>
      prec.right(
        C_PREC.ASSIGN,
        seq(
          field("left", $["UnaryExpression"]!),
          field(
            "operator",
            choice(
              semanticToken("operator", "="),
              semanticToken("operator", "+="),
              semanticToken("operator", "-="),
              semanticToken("operator", "*="),
              semanticToken("operator", "/="),
              semanticToken("operator", "%="),
              semanticToken("operator", "&="),
              semanticToken("operator", "|="),
              semanticToken("operator", "^="),
              semanticToken("operator", "<<="),
              semanticToken("operator", ">>="),
            ),
          ),
          field("right", $["Expression"]!),
        ),
      ),

    ConditionalExpression: ($) =>
      prec.right(
        C_PREC.CONDITIONAL,
        seq(
          field("condition", $["Expression"]!),
          semanticToken("operator", "?"),
          field("consequence", $["Expression"]!),
          semanticToken("operator", ":"),
          field("alternative", $["Expression"]!),
        ),
      ),

    BinaryExpression: ($) =>
      choice(
        prec.left(
          C_PREC.LOGICAL_OR,
          seq(field("left", $["Expression"]!), semanticToken("operator", "||"), field("right", $["Expression"]!)),
        ),
        prec.left(
          C_PREC.LOGICAL_AND,
          seq(field("left", $["Expression"]!), semanticToken("operator", "&&"), field("right", $["Expression"]!)),
        ),
        prec.left(
          C_PREC.BITWISE_OR,
          seq(field("left", $["Expression"]!), semanticToken("operator", "|"), field("right", $["Expression"]!)),
        ),
        prec.left(
          C_PREC.BITWISE_XOR,
          seq(field("left", $["Expression"]!), semanticToken("operator", "^"), field("right", $["Expression"]!)),
        ),
        prec.left(
          C_PREC.BITWISE_AND,
          seq(field("left", $["Expression"]!), semanticToken("operator", "&"), field("right", $["Expression"]!)),
        ),
        prec.left(
          C_PREC.EQUALITY,
          seq(
            field("left", $["Expression"]!),
            choice(semanticToken("operator", "=="), semanticToken("operator", "!=")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          C_PREC.RELATIONAL,
          seq(
            field("left", $["Expression"]!),
            choice(
              semanticToken("operator", "<"),
              semanticToken("operator", "<="),
              semanticToken("operator", ">"),
              semanticToken("operator", ">="),
            ),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          C_PREC.SHIFT,
          seq(
            field("left", $["Expression"]!),
            choice(semanticToken("operator", "<<"), semanticToken("operator", ">>")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          C_PREC.ADDITIVE,
          seq(
            field("left", $["Expression"]!),
            choice(semanticToken("operator", "+"), semanticToken("operator", "-")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          C_PREC.MULTIPLICATIVE,
          seq(
            field("left", $["Expression"]!),
            choice(semanticToken("operator", "*"), semanticToken("operator", "/"), semanticToken("operator", "%")),
            field("right", $["Expression"]!),
          ),
        ),
      ),

    CastExpression: ($) =>
      prec.right(C_PREC.UNARY, seq("(", field("type", $["TypeName"]!), ")", field("value", $["UnaryExpression"]!))),

    UnaryExpression: ($) =>
      choice(
        prec.right(
          C_PREC.UNARY,
          seq(
            choice(
              semanticToken("operator", "-"),
              semanticToken("operator", "+"),
              semanticToken("operator", "!"),
              semanticToken("operator", "~"),
              semanticToken("operator", "*"),
              semanticToken("operator", "&"),
            ),
            field("operand", $["Expression"]!),
          ),
        ),
        prec.right(
          C_PREC.UNARY,
          seq(
            choice(semanticToken("operator", "++"), semanticToken("operator", "--")),
            field("operand", $["UnaryExpression"]!),
          ),
        ),
        prec.right(
          C_PREC.UNARY,
          seq(semanticToken("keyword", "sizeof"), "(", field("type", choice($["TypeName"]!, $["Expression"]!)), ")"),
        ),
        prec.right(C_PREC.UNARY, seq(semanticToken("keyword", "sizeof"), field("operand", $["IDENTIFIER"]!))),
        $["CastExpression"]!,
        $["PostfixExpression"]!,
      ),

    PostfixExpression: ($) =>
      choice(
        $["CallExpression"]!,
        $["SubscriptExpression"]!,
        $["MemberExpression"]!,
        $["PointerMemberExpression"]!,
        $["PostfixIncrement"]!,
        $["CompoundLiteral"]!,
        $["PrimaryExpression"]!,
      ),

    CompoundLiteral: ($) =>
      prec(C_PREC.POSTFIX, seq("(", field("type", $["TypeName"]!), ")", field("initializer", $["InitializerList"]!))),

    CallExpression: ($) =>
      prec(
        C_PREC.POSTFIX,
        seq(field("callee", $["PostfixExpression"]!), "(", optional(field("arguments", $["ArgumentList"]!)), ")"),
      ),

    ArgumentList: ($) => seq($["Expression"]!, repeat(seq(",", $["Expression"]!))),

    SubscriptExpression: ($) =>
      prec(C_PREC.POSTFIX, seq(field("array", $["PostfixExpression"]!), "[", field("index", $["Expression"]!), "]")),

    MemberExpression: ($) =>
      prec(
        C_PREC.POSTFIX,
        seq(field("target", $["PostfixExpression"]!), ".", field("field", semanticToken("property", $["IDENTIFIER"]!))),
      ),

    PointerMemberExpression: ($) =>
      prec(
        C_PREC.POSTFIX,
        seq(
          field("target", $["PostfixExpression"]!),
          semanticToken("operator", "->"),
          field("field", semanticToken("property", $["IDENTIFIER"]!)),
        ),
      ),

    PostfixIncrement: ($) =>
      prec(
        C_PREC.POSTFIX,
        seq(
          field("operand", $["PostfixExpression"]!),
          choice(semanticToken("operator", "++"), semanticToken("operator", "--")),
        ),
      ),

    PrimaryExpression: ($) =>
      choice(
        field("name", $["IDENTIFIER"]!),
        field("number", $["NUMBER"]!),
        field("string", $["STRING_LITERAL"]!),
        field("char", $["CHAR_LITERAL"]!),
        seq("(", field("expression", $["Expression"]!), ")"),
      ),

    // ── Lexical Terminals ────────────────────────────────────────────────────

    IDENTIFIER: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    NUMBER: () =>
      semanticToken(
        "number",
        /(?:0[xX][0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?(?:[pP][+-]?[0-9]+)?|0[bB][01]+|0[0-7]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)[fFlLuU]*/,
      ),

    STRING_LITERAL: () => semanticToken("string", /"(?:[^"\\]|\\.)*"/),

    CHAR_LITERAL: () => semanticToken("string", /'(?:[^'\\]|\\.)*'/),
  },
  ui: {
    toolbarButtons: [
      {
        id: "autoLayout",
        label: "Auto-Layout Diagram",
        shortLabel: "Layout",
        tooltip: "Re-run automatic schematic layout on the current diagram",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        command: "editor:autoLayout",
      },
    ],
  },
});
