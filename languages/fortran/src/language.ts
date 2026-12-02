// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, def, field, language, optional, prec, repeat, semanticToken, seq, token } from "@modelscript/dsl";
import { fortranPolyglotConfig } from "./tgg/index.js";

/**
 * Precedence levels for Fortran arithmetic, relational, and logical expressions.
 */
export const FORTRAN_PREC = {
  ASSIGN: 1,
  OR: 2,
  AND: 3,
  NOT: 4,
  EQUALITY: 5,
  RELATIONAL: 6,
  CONCAT: 7,
  ADDITIVE: 8,
  MULTIPLICATIVE: 9,
  POWER: 10,
  UNARY: 11,
  CALL: 12,
  PRIMARY: 13,
} as const;

const FORTRAN_KEYWORD_TOKENS = [
  "subroutine",
  "function",
  "program",
  "module",
  "submodule",
  "end",
  "endif",
  "enddo",
  "endselect",
  "endtype",
  "endinterface",
  "endwhere",
  "endforall",
  "endblock",
  "endassociate",
  "endsubmodule",
  "endprocedure",
  "if",
  "then",
  "else",
  "elseif",
  "do",
  "while",
  "call",
  "return",
  "continue",
  "stop",
  "pause",
  "goto",
  "common",
  "parameter",
  "dimension",
  "implicit",
  "none",
  "intent",
  "in",
  "out",
  "inout",
  "save",
  "allocatable",
  "allocate",
  "deallocate",
  "nullify",
  "optional",
  "value",
  "pointer",
  "target",
  "protected",
  "volatile",
  "contiguous",
  "use",
  "only",
  "intrinsic",
  "non_intrinsic",
  "external",
  "public",
  "private",
  "contains",
  "interface",
  "procedure",
  "operator",
  "assignment",
  "pure",
  "elemental",
  "recursive",
  "result",
  "select",
  "case",
  "default",
  "exit",
  "cycle",
  "print",
  "write",
  "read",
  "open",
  "close",
  "format",
  "type",
  "class",
  "abstract",
  "extends",
  "generic",
  "pass",
  "nopass",
  "deferred",
  "non_overridable",
  "final",
  "concurrent",
  "bind",
  "import",
  "sync",
  "codimension",
  "where",
  "elsewhere",
  "forall",
  "block",
  "associate",
  "data",
  "equivalence",
  "TIME",
  "DELT",
  "FIRSTSTEP",
];

const FORTRAN_TYPE_TOKENS = [
  "real",
  "integer",
  "double",
  "precision",
  "logical",
  "complex",
  "character",
  "storf",
  "stori",
];

/**
 * WebAssembly GLR Language definition for Fortran 77/90/95/2003/2008 engineering subroutines and scripts.
 */
export const fortranLanguage = language({
  name: "fortran",
  fileExtensions: [".f", ".for", ".f77", ".f90", ".f95", ".f03", ".f08"],
  maturity: "experimental",
  lsp: {
    fileExtensions: [".f", ".for", ".f77", ".f90", ".f95", ".f03", ".f08"],
    icons: {
      light: "./assets/fortran/icon-light.png",
      dark: "./assets/fortran/icon-dark.png",
    },
  },

  symbols: {
    SubroutineDeclaration: { name: "name", kind: "Function", scope: true, icon: "symbol-function" },
    FunctionDeclaration: { name: "name", kind: "Function", scope: true, icon: "symbol-function" },
    ModuleDeclaration: { name: "name", kind: "Module", scope: true, icon: "symbol-module" },
    SubmoduleDeclaration: { name: "name", kind: "Module", scope: true, icon: "symbol-module" },
    ProgramDeclaration: { name: "name", kind: "Module", scope: true, icon: "symbol-module" },
    TypeDeclaration: { name: "name", kind: "Struct", scope: true, icon: "symbol-struct" },
    Declarator: { name: "name", kind: "Variable", scope: false, icon: "symbol-variable" },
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
      {
        id: "simulateFortran",
        label: "Simulate Fortran Subroutine",
        shortLabel: "Simulate Fortran",
        tooltip: "Simulate Fortran Subroutine",
        icon: "play",
        views: ["diagram", "simulation"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "simulate_fortran",
      },
      {
        id: "verifyFortran",
        label: "Verify Formal Safety (CFG & Bounds)",
        shortLabel: "Verify Formal",
        tooltip: "Verify Formal Safety (CFG & Bounds)",
        icon: "shield-check",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "verify_fortran",
      },
      {
        id: "lowerFortranToDae",
        label: "Lower Fortran to DAE Arena",
        shortLabel: "Lower Fortran",
        tooltip: "Lower Fortran to DAE Arena",
        icon: "stack",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "lower_fortran_to_dae",
      },
      {
        id: "exportFortranFmu",
        label: "Export FMU 2.0/3.0",
        shortLabel: "Export FMU",
        tooltip: "Export FMU 2.0/3.0",
        icon: "download",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "export_fortran_fmu",
      },
      {
        id: "lintFortranFile",
        label: "Lint Fortran File",
        shortLabel: "Lint Fortran",
        tooltip: "Lint Fortran File",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 60,
        actionId: "lint_fortran_file",
      },
    ],
  },
  actions: [
    {
      id: "simulate_fortran",
      title: "Simulate Fortran Subroutine",
      description: "Executes the Fortran subroutine or time-stepping kernel in-browser and plots output trajectories.",
      category: "simulate",
      output: { type: "timeseries" },
    },
    {
      id: "verify_fortran",
      title: "Verify Formal Safety (CFG & Bounds)",
      description: "Runs static abstract interpretation and DAE reachability verification on the Fortran routine.",
      category: "verify",
      output: { type: "json" },
    },
    {
      id: "lint_fortran_file",
      title: "Lint Fortran File",
      description:
        "Runs Fortran static analysis rules (M4070–M4104) for declarations, bounds, control flow, types, shapes, derived components, interfaces, OOP, BIND(C), DO CONCURRENT, and intents.",
      category: "verify",
      output: { type: "json" },
    },
    {
      id: "lower_fortran_to_dae",
      title: "Lower Fortran to DAE Arena",
      description: "Lowers Fortran procedural equations and state derivatives directly into the WebAssembly DAE arena.",
      category: "transform",
      output: { type: "json" },
    },
    {
      id: "export_fortran_fmu",
      title: "Export FMU 2.0/3.0",
      description:
        "Compiles the Fortran subroutine and equations into a standalone FMI 2.0/3.0 FMU archive with C and WASM sources.",
      category: "export",
      output: { type: "json" },
    },
  ],

  polyglot: fortranPolyglotConfig,

  primitives: {
    lineComment: "!",
  },

  reserved: {
    keyword: () =>
      Array.from(new Set([...FORTRAN_KEYWORD_TOKENS, ...FORTRAN_KEYWORD_TOKENS.map((k) => k.toUpperCase())])).map((k) =>
        token(k),
      ),
    type: () =>
      Array.from(new Set([...FORTRAN_TYPE_TOKENS, ...FORTRAN_TYPE_TOKENS.map((t) => t.toUpperCase())])).map((t) =>
        token(t),
      ),
    operator: () =>
      [
        "+",
        "-",
        "*",
        "/",
        "//",
        "**",
        "^",
        "=",
        "=>",
        "==",
        "/=",
        "!=",
        "<",
        "<=",
        ">",
        ">=",
        "::",
        "%",
        "&&",
        "||",
        ".AND.",
        ".OR.",
        ".NOT.",
        ".EQ.",
        ".NE.",
        ".LT.",
        ".LE.",
        ".GT.",
        ".GE.",
        ".and.",
        ".or.",
        ".not.",
        ".eq.",
        ".ne.",
        ".lt.",
        ".le.",
        ".gt.",
        ".ge.",
      ].map((o) => token(o)),
  },

  conflicts: ($) => [
    [$["BlockIfStatement"]!, $["InlineIfStatement"]!, $["ArithmeticIfStatement"]!],
    [$["WhereStatement"]!, $["WhereBlockBody"]!],
    [$["ForallStatement"]!, $["ForallBlockBody"]!],
    [$["LabeledDoStatement"]!, $["ContinueStatement"]!],
    [$["LabeledContinueEnd"]!, $["ContinueStatement"]!],
    [$["DoStatement"]!, $["Target"]!],
    [$["LabeledDoStatement"]!, $["Target"]!],
    [$["StopStatement"]!, $["NUMBER"]!],
    [$["PauseStatement"]!, $["NUMBER"]!],
    [
      $["WriteStatement"]!,
      $["ExpressionList"]!,
      $["NUMBER"]!,
      $["IDENTIFIER"]!,
      $["STATE_ARRAY"]!,
      $["PORT_IDENTIFIER"]!,
      $["DIM_DIRECTIVE"]!,
    ],
    [
      $["ReadStatement"]!,
      $["ExpressionList"]!,
      $["NUMBER"]!,
      $["IDENTIFIER"]!,
      $["STATE_ARRAY"]!,
      $["PORT_IDENTIFIER"]!,
      $["DIM_DIRECTIVE"]!,
    ],
    [$["DataStatement"]!, $["IDENTIFIER"]!, $["STATE_ARRAY"]!, $["PORT_IDENTIFIER"]!, $["DIM_DIRECTIVE"]!],
    [$["DataValue"]!, $["PrimaryExpression"]!],
    [$["DataValue"]!, $["BinaryExpression"]!],
    [$["END_PROGRAM"]!, $["IDENTIFIER"]!],
    [$["END_MODULE"]!, $["IDENTIFIER"]!],
    [$["END_SUBROUTINE"]!, $["IDENTIFIER"]!],
    [$["END_FUNCTION"]!, $["IDENTIFIER"]!],
    [$["ImportStatement"]!, $["IDENTIFIER"]!],
    [$["UseStatement"]!, $["IDENTIFIER"]!],
    [$["IoControlItem"]!, $["PrimaryExpression"]!],
    [$["ArrayOrCallRef"]!, $["Target"]!],
    [$["ArrayOrCallRef"]!, $["ComponentRef"]!],
    [$["AssignmentStatement"]!, $["PointerAssignmentStatement"]!],
    [$["SubroutineDeclaration"]!, $["Target"]!],
    [$["FunctionDeclaration"]!, $["Target"]!],
    [$["ModuleDeclaration"]!, $["Target"]!],
    [$["ProgramDeclaration"]!, $["Target"]!],
  ],

  extras: () => [/[ \t\r\n]+/, semanticToken("comment", /![^\n]*/)],

  rules: {
    SourceFile: ($) => repeat(choice($["ProgramUnit"]!, $["Statement"]!)),

    _EmptyStatement: () => ";",

    // ── Program Units ────────────────────────────────────────────────────────

    ProgramUnit: ($) =>
      choice(
        $["ProgramDeclaration"]!,
        $["SubroutineDeclaration"]!,
        $["FunctionDeclaration"]!,
        $["ModuleDeclaration"]!,
        $["SubmoduleDeclaration"]!,
      ),

    ProcedurePrefix: ($) =>
      choice($["PURE_KEYWORD"]!, $["ELEMENTAL_KEYWORD"]!, $["RECURSIVE_KEYWORD"]!, $["MODULE_KEYWORD"]!),

    _IntrinsicTypeSpec: ($) =>
      seq(
        $["TYPE_SPECIFIER"]!,
        optional(
          choice(
            seq("*", choice(field("len", $["NUMBER"]!), seq("(", choice("*", $["Expression"]!), ")"))),
            seq("(", field("kind", $["KindSelectorItem"]!), repeat(seq(",", $["KindSelectorItem"]!)), ")"),
          ),
        ),
      ),

    FunctionReturnType: ($) => choice($["DerivedTypeSpec"]!, $["ClassTypeSpec"]!, $["_IntrinsicTypeSpec"]!),

    BindCSpec: ($) =>
      seq(
        $["BIND_KEYWORD"]!,
        "(",
        $["IDENTIFIER"]!,
        optional(seq(",", $["IDENTIFIER"]!, "=", field("bindName", $["Expression"]!))),
        ")",
      ),

    ProgramDeclaration: ($) =>
      def({
        syntax: seq(
          $["PROGRAM_KEYWORD"]!,
          field("name", semanticToken("namespace", $["IDENTIFIER"]!, ["declaration"])),
          repeat($["Statement"]!),
          optional(seq($["CONTAINS_KEYWORD"]!, repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!)))),
          $["END_PROGRAM"]!,
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Program",
          name: self["name"] ?? "",
        }),
      }),

    SubroutineDeclaration: ($) =>
      def({
        syntax: seq(
          choice(
            $["SUBROUTINE_KEYWORD"]!,
            seq($["ProcedurePrefix"]!, repeat($["ProcedurePrefix"]!), $["SUBROUTINE_KEYWORD"]!),
          ),
          field("name", semanticToken("function", $["IDENTIFIER"]!, ["declaration"])),
          optional(seq("(", optional(field("parameters", $["ParameterList"]!)), ")")),
          optional(field("bind", $["BindCSpec"]!)),
          repeat($["Statement"]!),
          optional(seq($["CONTAINS_KEYWORD"]!, repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!)))),
          $["END_SUBROUTINE"]!,
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Subroutine",
          name: self["name"] ?? "",
        }),
      }),

    FunctionDeclaration: ($) =>
      def({
        syntax: seq(
          choice(
            $["FUNCTION_KEYWORD"]!,
            seq(field("returnType", $["FunctionReturnType"]!), $["FUNCTION_KEYWORD"]!),
            seq(
              field("returnType", $["FunctionReturnType"]!),
              $["ProcedurePrefix"]!,
              repeat($["ProcedurePrefix"]!),
              $["FUNCTION_KEYWORD"]!,
            ),
            seq(
              $["ProcedurePrefix"]!,
              repeat($["ProcedurePrefix"]!),
              optional(field("returnType", $["FunctionReturnType"]!)),
              $["FUNCTION_KEYWORD"]!,
            ),
          ),
          field("name", semanticToken("function", $["IDENTIFIER"]!, ["declaration"])),
          optional(seq("(", optional(field("parameters", $["ParameterList"]!)), ")")),
          repeat(
            choice(
              seq(
                $["RESULT_KEYWORD"]!,
                "(",
                field("resultVar", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
                ")",
              ),
              field("bind", $["BindCSpec"]!),
            ),
          ),
          repeat($["Statement"]!),
          optional(seq($["CONTAINS_KEYWORD"]!, repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!)))),
          $["END_FUNCTION"]!,
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Function",
          name: self["name"] ?? "",
        }),
      }),

    ModuleDeclaration: ($) =>
      def({
        syntax: seq(
          $["MODULE_KEYWORD"]!,
          field("name", semanticToken("namespace", $["IDENTIFIER"]!, ["declaration"])),
          repeat($["Statement"]!),
          optional(seq($["CONTAINS_KEYWORD"]!, repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!)))),
          $["END_MODULE"]!,
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Module",
          name: self["name"] ?? "",
        }),
      }),

    ParentIdentifier: ($) =>
      seq(
        field("ancestor", semanticToken("namespace", $["IDENTIFIER"]!)),
        optional(seq(":", field("parent", semanticToken("namespace", $["IDENTIFIER"]!)))),
      ),

    SeparateModuleSubprogram: ($) =>
      def({
        syntax: seq(
          $["MODULE_PROCEDURE_KW"]!,
          field("name", semanticToken("function", $["IDENTIFIER"]!, ["declaration"])),
          repeat($["Statement"]!),
          optional(seq($["CONTAINS_KEYWORD"]!, repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!)))),
          $["END_PROCEDURE"]!,
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Subroutine",
          name: self["name"] ?? "",
        }),
      }),

    SubmoduleDeclaration: ($) =>
      def({
        syntax: seq(
          $["SUBMODULE_KEYWORD"]!,
          "(",
          $["ParentIdentifier"]!,
          ")",
          field("name", semanticToken("namespace", $["IDENTIFIER"]!, ["declaration"])),
          repeat($["Statement"]!),
          optional(
            seq(
              $["CONTAINS_KEYWORD"]!,
              repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!, $["SeparateModuleSubprogram"]!)),
            ),
          ),
          $["END_SUBMODULE"]!,
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Module",
          name: self["name"] ?? "",
        }),
      }),

    END_PROGRAM: ($) =>
      choice(seq($["END_PROGRAM_KW"]!, optional(field("endName", $["IDENTIFIER"]!))), $["END_KEYWORD"]!),

    END_SUBROUTINE: ($) =>
      choice(seq($["END_SUBROUTINE_KW"]!, optional(field("endName", $["IDENTIFIER"]!))), $["END_KEYWORD"]!),

    END_FUNCTION: ($) =>
      choice(seq($["END_FUNCTION_KW"]!, optional(field("endName", $["IDENTIFIER"]!))), $["END_KEYWORD"]!),

    END_MODULE: ($) =>
      choice(seq($["END_MODULE_KW"]!, optional(field("endName", $["IDENTIFIER"]!))), $["END_KEYWORD"]!),

    END_SUBMODULE: ($) =>
      choice(seq($["END_SUBMODULE_KW"]!, optional(field("endName", $["IDENTIFIER"]!))), $["END_KEYWORD"]!),

    END_PROCEDURE: ($) =>
      choice(seq($["END_PROCEDURE_KW"]!, optional(field("endName", $["IDENTIFIER"]!))), $["END_KEYWORD"]!),

    ParameterList: ($) =>
      seq(
        semanticToken("parameter", $["IDENTIFIER"]!, ["declaration"]),
        repeat(seq(",", semanticToken("parameter", $["IDENTIFIER"]!, ["declaration"]))),
      ),

    // ── Statements ───────────────────────────────────────────────────────────

    Statement: ($) => choice($["_StatementBody"]!, seq($["NUMBER"]!, $["_StatementBody"]!), $["_EmptyStatement"]!),

    _StatementBody: ($) =>
      choice(
        $["UseStatement"]!,
        $["ImportStatement"]!,
        $["DeclarationStatement"]!,
        $["ProcedureDeclarationStatement"]!,
        $["TypeDeclaration"]!,
        $["InterfaceBlock"]!,
        $["AllocateStatement"]!,
        $["DeallocateStatement"]!,
        $["NullifyStatement"]!,
        $["CommonStatement"]!,
        $["EquivalenceStatement"]!,
        $["DataStatement"]!,
        $["ParameterStatement"]!,
        $["DimensionStatement"]!,
        $["CodimensionStatement"]!,
        $["ImplicitStatement"]!,
        $["ExternalStatement"]!,
        $["IntrinsicStatement"]!,
        $["PublicPrivateStatement"]!,
        $["SaveStatement"]!,
        $["PointerAssignmentStatement"]!,
        $["AssignmentStatement"]!,
        $["BlockIfStatement"]!,
        $["ArithmeticIfStatement"]!,
        $["InlineIfStatement"]!,
        $["SelectCaseStatement"]!,
        $["SelectTypeStatement"]!,
        $["DoWhileStatement"]!,
        $["DoConcurrentStatement"]!,
        $["LabeledDoStatement"]!,
        $["DoStatement"]!,
        $["WhereStatement"]!,
        $["ForallStatement"]!,
        $["BlockStatement"]!,
        $["AssociateStatement"]!,
        $["CallStatement"]!,
        $["ReturnStatement"]!,
        $["StopStatement"]!,
        $["PauseStatement"]!,
        $["ExitStatement"]!,
        $["CycleStatement"]!,
        $["GotoStatement"]!,
        $["PrintStatement"]!,
        $["WriteStatement"]!,
        $["ReadStatement"]!,
        $["OpenStatement"]!,
        $["CloseStatement"]!,
        $["FormatStatement"]!,
        $["ContinueStatement"]!,
        $["SyncAllStatement"]!,
        $["SyncImagesStatement"]!,
        $["SyncMemoryStatement"]!,
      ),

    UseRename: ($) =>
      seq(
        field("local", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
        semanticToken("operator", "=>"),
        field("original", $["IDENTIFIER"]!),
      ),

    UseOnlyItem: ($) => choice($["UseRename"]!, $["IDENTIFIER"]!),

    UseStatement: ($) =>
      seq(
        $["USE_KEYWORD"]!,
        optional(seq(",", choice($["INTRINSIC_KEYWORD"]!, $["NON_INTRINSIC_KEYWORD"]!))),
        optional(semanticToken("operator", "::")),
        field("module", semanticToken("namespace", $["IDENTIFIER"]!)),
        optional(
          choice(
            seq(",", $["ONLY_KEYWORD"]!, ":", optional(seq($["UseOnlyItem"]!, repeat(seq(",", $["UseOnlyItem"]!))))),
            seq(",", $["UseRename"]!, repeat(seq(",", $["UseRename"]!))),
          ),
        ),
      ),

    ImportStatement: ($) =>
      choice(
        $["IMPORT_KEYWORD"]!,
        seq($["IMPORT_KEYWORD"]!, "::", $["IdentifierList"]!),
        seq($["IMPORT_KEYWORD"]!, $["IdentifierList"]!),
        seq(
          $["IMPORT_KEYWORD"]!,
          ",",
          choice($["NONE_KEYWORD"]!, seq($["ONLY_KEYWORD"]!, ":", $["IdentifierList"]!), $["IDENTIFIER"]!),
        ),
      ),

    AllocateStatement: ($) => seq($["ALLOCATE_KEYWORD"]!, "(", field("items", $["ArgumentList"]!), ")"),

    DeallocateStatement: ($) => seq($["DEALLOCATE_KEYWORD"]!, "(", field("items", $["ArgumentList"]!), ")"),

    NullifyStatement: ($) => seq($["NULLIFY_KEYWORD"]!, "(", field("items", $["ArgumentList"]!), ")"),

    DerivedTypeSpec: ($) =>
      seq($["TYPE_KEYWORD"]!, "(", choice("*", field("typeName", semanticToken("type", $["IDENTIFIER"]!))), ")"),

    ClassTypeSpec: ($) =>
      seq($["CLASS_KEYWORD"]!, "(", choice("*", field("typeName", semanticToken("type", $["IDENTIFIER"]!))), ")"),

    TypeAttribute: ($) =>
      choice(
        $["PUBLIC_KEYWORD"]!,
        $["PRIVATE_KEYWORD"]!,
        $["ABSTRACT_KEYWORD"]!,
        $["BindCSpec"]!,
        seq($["EXTENDS_KEYWORD"]!, "(", $["IDENTIFIER"]!, ")"),
      ),

    TypeBoundBindingAttr: ($) =>
      choice(
        $["PUBLIC_KEYWORD"]!,
        $["PRIVATE_KEYWORD"]!,
        $["DEFERRED_KEYWORD"]!,
        $["NON_OVERRIDABLE_KEYWORD"]!,
        $["NOPASS_KEYWORD"]!,
        seq($["PASS_KEYWORD"]!, optional(seq("(", $["IDENTIFIER"]!, ")"))),
      ),

    TypeBoundBinding: ($) =>
      seq(field("binding", $["IDENTIFIER"]!), optional(seq("=>", field("target", $["IDENTIFIER"]!)))),

    TypeBoundProcedureStatement: ($) =>
      seq(
        $["PROCEDURE_KEYWORD"]!,
        optional(seq("(", field("interfaceName", $["IDENTIFIER"]!), ")")),
        repeat(seq(",", $["TypeBoundBindingAttr"]!)),
        optional("::"),
        $["TypeBoundBinding"]!,
        repeat(seq(",", $["TypeBoundBinding"]!)),
      ),

    TypeBoundGenericStatement: ($) =>
      seq(
        $["GENERIC_KEYWORD"]!,
        optional(seq(",", choice($["PUBLIC_KEYWORD"]!, $["PRIVATE_KEYWORD"]!))),
        "::",
        field("genericSpec", choice($["IDENTIFIER"]!, $["InterfaceGenericSpec"]!)),
        "=>",
        $["IdentifierList"]!,
      ),

    TypeBoundFinalStatement: ($) => seq($["FINAL_KEYWORD"]!, optional("::"), $["IdentifierList"]!),

    TypeBoundMember: ($) =>
      choice(
        $["TypeBoundProcedureStatement"]!,
        $["TypeBoundGenericStatement"]!,
        $["TypeBoundFinalStatement"]!,
        $["PublicPrivateStatement"]!,
      ),

    TypeDeclaration: ($) =>
      seq(
        $["TYPE_KEYWORD"]!,
        repeat(seq(",", $["TypeAttribute"]!)),
        optional(semanticToken("operator", "::")),
        field("name", semanticToken("class", $["IDENTIFIER"]!, ["declaration"])),
        repeat($["Statement"]!),
        optional(seq($["CONTAINS_KEYWORD"]!, repeat($["TypeBoundMember"]!))),
        $["END_TYPE"]!,
      ),

    ProcedureDeclarationStatement: ($) =>
      seq(
        $["PROCEDURE_KEYWORD"]!,
        optional(
          seq(
            "(",
            optional(
              field(
                "interfaceName",
                choice($["IDENTIFIER"]!, $["DerivedTypeSpec"]!, $["ClassTypeSpec"]!, $["_IntrinsicTypeSpec"]!),
              ),
            ),
            ")",
          ),
        ),
        repeat(seq(",", $["AttributeSpec"]!)),
        optional("::"),
        field("declarators", $["DeclaratorList"]!),
      ),

    InterfaceGenericSpec: ($) =>
      choice(
        seq(
          $["OPERATOR_KEYWORD"]!,
          "(",
          choice(
            "+",
            "-",
            "*",
            "/",
            "**",
            "//",
            "==",
            "/=",
            "<",
            "<=",
            ">",
            ">=",
            $["LOGICAL_OR"]!,
            $["LOGICAL_AND"]!,
            $["EQUALITY_OP"]!,
            $["RELATIONAL_OP"]!,
            $["LOGICAL_NOT"]!,
          ),
          ")",
        ),
        seq($["ASSIGNMENT_KEYWORD"]!, "(", "=", ")"),
      ),

    ModuleProcedureStatement: ($) => seq($["MODULE_PROCEDURE_KW"]!, $["IdentifierList"]!),

    InterfaceBlock: ($) =>
      seq(
        optional($["ABSTRACT_KEYWORD"]!),
        $["INTERFACE_KEYWORD"]!,
        optional(field("name", choice($["IDENTIFIER"]!, $["InterfaceGenericSpec"]!))),
        repeat(choice($["SubroutineDeclaration"]!, $["FunctionDeclaration"]!, $["ModuleProcedureStatement"]!)),
        $["END_INTERFACE"]!,
      ),

    KindSelectorItem: ($) => seq(optional($["KIND_PREFIX"]!), choice("*", $["Expression"]!)),

    DeclarationStatement: ($) =>
      seq(
        field("type", choice($["DerivedTypeSpec"]!, $["ClassTypeSpec"]!, $["_IntrinsicTypeSpec"]!)),
        repeat(seq(",", $["AttributeSpec"]!)),
        optional("::"),
        field("declarators", $["DeclaratorList"]!),
      ),

    CoarrayBound: ($) =>
      choice(
        "*",
        seq(":", optional($["Expression"]!)),
        seq($["Expression"]!, optional(seq(":", optional(choice("*", $["Expression"]!))))),
      ),

    CoarraySpec: ($) => seq("[", $["CoarrayBound"]!, repeat(seq(",", $["CoarrayBound"]!)), "]"),

    AttributeSpec: ($) =>
      choice(
        seq($["INTENT_KEYWORD"]!, "(", field("intent", $["INTENT_SPEC"]!), ")"),
        $["PARAMETER_KEYWORD"]!,
        seq($["DIMENSION_KEYWORD"]!, "(", $["DimensionList"]!, ")"),
        seq($["CODIMENSION_KEYWORD"]!, optional($["CoarraySpec"]!)),
        $["BindCSpec"]!,
        $["SAVE_KEYWORD"]!,
        $["ALLOCATABLE_KEYWORD"]!,
        $["OPTIONAL_KEYWORD"]!,
        $["VALUE_KEYWORD"]!,
        $["POINTER_KEYWORD"]!,
        $["TARGET_KEYWORD"]!,
        $["PROTECTED_KEYWORD"]!,
        $["VOLATILE_KEYWORD"]!,
        $["CONTIGUOUS_KEYWORD"]!,
        $["PUBLIC_KEYWORD"]!,
        $["PRIVATE_KEYWORD"]!,
        $["EXTERNAL_KEYWORD"]!,
        $["INTRINSIC_KEYWORD"]!,
      ),

    DeclaratorList: ($) => seq($["Declarator"]!, repeat(seq(",", $["Declarator"]!))),

    Declarator: ($) =>
      seq(
        field("name", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
        optional(seq("*", choice($["NUMBER"]!, seq("(", choice("*", $["Expression"]!), ")")))),
        optional(seq("(", field("dimensions", $["DimensionList"]!), ")")),
        optional(field("codimensions", $["CoarraySpec"]!)),
        optional(
          choice(
            seq(semanticToken("operator", "="), field("init", $["Expression"]!)),
            seq(semanticToken("operator", "=>"), field("init", $["Expression"]!)),
          ),
        ),
      ),

    SubscriptItem: ($) =>
      choice(
        seq(":", optional(seq($["Expression"]!, optional(seq(":", $["Expression"]!))))),
        seq($["Expression"]!, optional(seq(":", optional($["Expression"]!), optional(seq(":", $["Expression"]!))))),
      ),

    DimensionList: ($) => seq($["SubscriptItem"]!, repeat(seq(",", $["SubscriptItem"]!))),

    DimensionStatement: ($) => seq($["DIMENSION_KEYWORD"]!, optional("::"), $["DeclaratorList"]!),

    CodimensionStatement: ($) => seq($["CODIMENSION_KEYWORD"]!, optional("::"), $["DeclaratorList"]!),

    CommonStatement: ($) =>
      def({
        syntax: seq(
          $["COMMON_KEYWORD"]!,
          "/",
          field("name", optional(semanticToken("namespace", $["IDENTIFIER"]!, ["declaration"]))),
          "/",
          field("variables", $["DeclaratorList"]!),
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "CommonBlock",
          name: self["name"] ?? "BLANK_COMMON",
        }),
      }),

    EquivalenceSet: ($) => seq("(", $["Expression"]!, repeat(seq(",", $["Expression"]!)), ")"),

    EquivalenceStatement: ($) =>
      seq($["EQUIVALENCE_KEYWORD"]!, $["EquivalenceSet"]!, repeat(seq(",", $["EquivalenceSet"]!))),

    DataTargetItem: ($) => choice(seq("(", $["ArgumentList"]!, ")"), $["Target"]!),

    DataTargetList: ($) => seq($["DataTargetItem"]!, repeat(seq(",", $["DataTargetItem"]!))),

    DataValue: ($) => choice($["Expression"]!, seq($["NUMBER"]!, "*", choice($["STRING"]!, $["BOOLEAN"]!))),

    DataValueList: ($) => seq($["DataValue"]!, repeat(seq(",", $["DataValue"]!))),

    DataStmtSet: ($) => seq($["DataTargetList"]!, "/", $["DataValueList"]!, "/"),

    DataStatement: ($) =>
      seq($["DATA_KEYWORD"]!, $["DataStmtSet"]!, repeat(choice($["DataStmtSet"]!, seq(",", $["DataStmtSet"]!)))),

    ParameterStatement: ($) =>
      seq($["PARAMETER_KEYWORD"]!, "(", field("assignments", $["ParameterAssignmentList"]!), ")"),

    ParameterAssignmentList: ($) => seq($["ParameterAssignment"]!, repeat(seq(",", $["ParameterAssignment"]!))),

    ParameterAssignment: ($) =>
      seq(
        field("name", semanticToken("variable", $["IDENTIFIER"]!, ["declaration", "readonly"])),
        semanticToken("operator", "="),
        field("value", $["Expression"]!),
      ),

    ImplicitNoneSpec: ($) => choice($["TYPE_KEYWORD"]!, $["EXTERNAL_KEYWORD"]!),

    ImplicitRange: ($) => seq($["IDENTIFIER"]!, optional(seq("-", $["IDENTIFIER"]!))),

    ImplicitGroup: ($) =>
      seq($["TYPE_SPECIFIER"]!, "(", $["ImplicitRange"]!, repeat(seq(",", $["ImplicitRange"]!)), ")"),

    ImplicitStatement: ($) =>
      seq(
        $["IMPLICIT_KEYWORD"]!,
        choice(
          seq(
            $["NONE_KEYWORD"]!,
            optional(seq("(", $["ImplicitNoneSpec"]!, repeat(seq(",", $["ImplicitNoneSpec"]!)), ")")),
          ),
          seq($["ImplicitGroup"]!, repeat(seq(",", $["ImplicitGroup"]!))),
        ),
      ),

    ExternalStatement: ($) => seq($["EXTERNAL_KEYWORD"]!, optional("::"), $["IdentifierList"]!),

    IntrinsicStatement: ($) => seq($["INTRINSIC_KEYWORD"]!, optional("::"), $["IdentifierList"]!),

    PublicPrivateStatement: ($) =>
      seq(choice($["PUBLIC_KEYWORD"]!, $["PRIVATE_KEYWORD"]!), optional(seq("::", $["IdentifierList"]!))),

    SaveStatement: ($) =>
      seq($["SAVE_KEYWORD"]!, optional(choice(seq("::", $["IdentifierList"]!), seq("/", $["IDENTIFIER"]!, "/")))),

    IdentifierList: ($) => seq($["IDENTIFIER"]!, repeat(seq(",", $["IDENTIFIER"]!))),

    // ── Assignments & Procedural Statements ──────────────────────────────────

    AssignmentStatement: ($) =>
      seq(field("target", $["Target"]!), semanticToken("operator", "="), field("value", $["Expression"]!)),

    PointerAssignmentStatement: ($) =>
      seq(field("pointer", $["Target"]!), semanticToken("operator", "=>"), field("target", $["Expression"]!)),

    Target: ($) => choice($["StateRef"]!, $["PortRef"]!, $["ComponentRef"]!, $["ArrayOrCallRef"]!, $["IDENTIFIER"]!),

    StateRef: ($) => seq(field("array", $["STATE_ARRAY"]!), "(", field("index", $["Expression"]!), ")"),

    PortRef: ($) => choice(field("name", $["PORT_IDENTIFIER"]!), field("dim", $["DIM_DIRECTIVE"]!)),

    ComponentRef: ($) =>
      prec.left(
        FORTRAN_PREC.CALL,
        seq(
          field("object", choice($["ComponentRef"]!, $["ArrayOrCallRef"]!, $["IDENTIFIER"]!)),
          semanticToken("operator", "%"),
          field("member", semanticToken("property", $["IDENTIFIER"]!)),
        ),
      ),

    BlockIfStatement: ($) =>
      seq(
        $["IF_KEYWORD"]!,
        "(",
        field("condition", $["Expression"]!),
        ")",
        $["THEN_KEYWORD"]!,
        repeat($["Statement"]!),
        repeat($["ElseIfClause"]!),
        optional($["ElseClause"]!),
        $["END_IF"]!,
      ),

    ElseIfClause: ($) =>
      seq($["ELSE_IF"]!, "(", field("condition", $["Expression"]!), ")", $["THEN_KEYWORD"]!, repeat($["Statement"]!)),

    ElseClause: ($) => seq($["ELSE_KEYWORD"]!, repeat($["Statement"]!)),

    ArithmeticIfStatement: ($) =>
      seq(
        $["IF_KEYWORD"]!,
        "(",
        field("condition", $["Expression"]!),
        ")",
        field("negLabel", $["NUMBER"]!),
        ",",
        field("zeroLabel", $["NUMBER"]!),
        ",",
        field("posLabel", $["NUMBER"]!),
      ),

    InlineIfStatement: ($) =>
      prec.right(
        1,
        seq($["IF_KEYWORD"]!, "(", field("condition", $["Expression"]!), ")", field("action", $["InlineAction"]!)),
      ),

    InlineAction: ($) =>
      choice(
        $["AssignmentStatement"]!,
        $["PointerAssignmentStatement"]!,
        $["CallStatement"]!,
        $["ReturnStatement"]!,
        $["StopStatement"]!,
        $["ExitStatement"]!,
        $["CycleStatement"]!,
        $["GotoStatement"]!,
        $["PrintStatement"]!,
        $["WriteStatement"]!,
        $["ReadStatement"]!,
        $["AllocateStatement"]!,
        $["DeallocateStatement"]!,
        $["ContinueStatement"]!,
      ),

    SelectCaseStatement: ($) =>
      seq(
        $["SELECT_CASE_KW"]!,
        "(",
        field("selector", $["Expression"]!),
        ")",
        repeat($["CaseClause"]!),
        $["END_SELECT"]!,
      ),

    SelectTypeStatement: ($) =>
      seq(
        $["SELECT_TYPE_KW"]!,
        "(",
        field("selector", choice($["AssociateItem"]!, $["Expression"]!)),
        ")",
        repeat($["TypeGuardClause"]!),
        $["END_SELECT"]!,
      ),

    TypeGuardClause: ($) =>
      choice(
        seq(
          $["TYPE_IS_KW"]!,
          "(",
          field("guardType", choice($["_IntrinsicTypeSpec"]!, $["IDENTIFIER"]!)),
          ")",
          repeat($["Statement"]!),
        ),
        seq($["CLASS_IS_KW"]!, "(", field("guardType", $["IDENTIFIER"]!), ")", repeat($["Statement"]!)),
        seq($["CLASS_DEFAULT_KW"]!, repeat($["Statement"]!)),
      ),

    CaseClause: ($) =>
      seq(
        $["CASE_KEYWORD"]!,
        choice($["DEFAULT_KEYWORD"]!, seq("(", $["CaseSelectorList"]!, ")")),
        repeat($["Statement"]!),
      ),

    CaseSelectorList: ($) => seq($["CaseSelector"]!, repeat(seq(",", $["CaseSelector"]!))),

    CaseSelector: ($) =>
      choice(seq($["Expression"]!, optional(seq(":", optional($["Expression"]!)))), seq(":", $["Expression"]!)),

    DoStatement: ($) =>
      choice(
        seq(
          $["DO_KEYWORD"]!,
          field("variable", $["IDENTIFIER"]!),
          "=",
          field("start", $["Expression"]!),
          ",",
          field("end", $["Expression"]!),
          optional(seq(",", field("step", $["Expression"]!))),
          repeat($["Statement"]!),
          $["END_DO"]!,
        ),
        seq($["DO_KEYWORD"]!, $["END_DO"]!),
        seq($["DO_KEYWORD"]!, $["Statement"]!, repeat($["Statement"]!), $["END_DO"]!),
      ),

    DoWhileStatement: ($) =>
      choice(
        seq(
          $["DO_KEYWORD"]!,
          ",",
          $["WHILE_KEYWORD"]!,
          "(",
          field("condition", $["Expression"]!),
          ")",
          repeat($["Statement"]!),
          $["END_DO"]!,
        ),
        seq(
          $["DO_KEYWORD"]!,
          $["WHILE_KEYWORD"]!,
          "(",
          field("condition", $["Expression"]!),
          ")",
          repeat($["Statement"]!),
          $["END_DO"]!,
        ),
      ),

    DoConcurrentHeader: ($) =>
      seq(
        "(",
        optional(seq($["_IntrinsicTypeSpec"]!, "::")),
        $["ForallTriplet"]!,
        repeat(seq(",", $["ForallTriplet"]!)),
        optional(seq(",", field("mask", $["Expression"]!))),
        ")",
      ),

    DoConcurrentStatement: ($) =>
      seq(
        $["DO_KEYWORD"]!,
        optional(","),
        $["CONCURRENT_KEYWORD"]!,
        field("header", $["DoConcurrentHeader"]!),
        repeat($["Statement"]!),
        $["END_DO"]!,
      ),

    LabeledDoStatement: ($) =>
      choice(
        seq(
          $["DO_KEYWORD"]!,
          field("label", $["NUMBER"]!),
          ",",
          field("variable", $["IDENTIFIER"]!),
          "=",
          field("start", $["Expression"]!),
          ",",
          field("end", $["Expression"]!),
          optional(seq(",", field("step", $["Expression"]!))),
          repeat($["Statement"]!),
          choice($["END_DO"]!, $["LabeledContinueEnd"]!),
        ),
        seq(
          $["DO_KEYWORD"]!,
          field("label", $["NUMBER"]!),
          field("variable", $["IDENTIFIER"]!),
          "=",
          field("start", $["Expression"]!),
          ",",
          field("end", $["Expression"]!),
          optional(seq(",", field("step", $["Expression"]!))),
          repeat($["Statement"]!),
          choice($["END_DO"]!, $["LabeledContinueEnd"]!),
        ),
      ),

    LabeledContinueEnd: ($) => seq(field("label", $["NUMBER"]!), $["CONTINUE_KEYWORD"]!),

    ElsewhereClause: ($) =>
      seq($["ELSEWHERE_KEYWORD"]!, optional(seq("(", $["Expression"]!, ")")), repeat($["Statement"]!)),

    WhereBlockBody: ($) =>
      choice(
        seq($["Statement"]!, repeat($["Statement"]!), optional($["ElsewhereClause"]!), $["END_WHERE"]!),
        seq($["ElsewhereClause"]!, $["END_WHERE"]!),
        $["END_WHERE"]!,
      ),

    WhereStatement: ($) =>
      seq(
        $["WHERE_KEYWORD"]!,
        "(",
        field("mask", $["Expression"]!),
        ")",
        choice($["WhereBlockBody"]!, $["AssignmentStatement"]!),
      ),

    ForallTriplet: ($) =>
      seq(
        field("var", $["IDENTIFIER"]!),
        "=",
        field("start", $["Expression"]!),
        ":",
        field("end", $["Expression"]!),
        optional(seq(":", field("stride", $["Expression"]!))),
      ),

    ForallHeader: ($) =>
      seq("(", $["ForallTriplet"]!, repeat(seq(",", $["ForallTriplet"]!)), optional(seq(",", $["Expression"]!)), ")"),

    ForallBlockBody: ($) => choice(seq($["Statement"]!, repeat($["Statement"]!), $["END_FORALL"]!), $["END_FORALL"]!),

    ForallStatement: ($) =>
      seq($["FORALL_KEYWORD"]!, $["ForallHeader"]!, choice($["ForallBlockBody"]!, $["AssignmentStatement"]!)),

    BlockStatement: ($) => seq($["BLOCK_KEYWORD"]!, repeat($["Statement"]!), $["END_BLOCK"]!),

    AssociateItem: ($) => seq(field("alias", $["IDENTIFIER"]!), "=>", field("selector", $["Expression"]!)),

    AssociateStatement: ($) =>
      seq(
        $["ASSOCIATE_KEYWORD"]!,
        "(",
        $["AssociateItem"]!,
        repeat(seq(",", $["AssociateItem"]!)),
        ")",
        repeat($["Statement"]!),
        $["END_ASSOCIATE"]!,
      ),

    CallStatement: ($) =>
      seq(
        $["CALL_KEYWORD"]!,
        field("subroutine", choice($["ComponentRef"]!, semanticToken("function", $["IDENTIFIER"]!))),
        optional(seq("(", optional(field("arguments", $["ArgumentList"]!)), ")")),
      ),

    ReturnStatement: ($) => $["RETURN_KEYWORD"]!,

    StopStatement: ($) =>
      choice(prec(-1, $["STOP_KEYWORD"]!), seq($["STOP_KEYWORD"]!, choice($["NUMBER"]!, $["STRING"]!))),

    PauseStatement: ($) =>
      choice(prec(-1, $["PAUSE_KEYWORD"]!), seq($["PAUSE_KEYWORD"]!, choice($["NUMBER"]!, $["STRING"]!))),

    ExitStatement: ($) => $["EXIT_KEYWORD"]!,

    CycleStatement: ($) => $["CYCLE_KEYWORD"]!,

    NumberList: ($) => seq($["NUMBER"]!, repeat(seq(",", $["NUMBER"]!))),

    GotoStatement: ($) =>
      seq(
        $["GOTO_KEYWORD"]!,
        choice(
          field("label", $["NUMBER"]!),
          seq("(", field("labels", $["NumberList"]!), ")", optional(","), field("expr", $["Expression"]!)),
        ),
      ),

    ExpressionList: ($) => seq($["Expression"]!, repeat(seq(",", $["Expression"]!))),

    IoControlItem: ($) =>
      choice("*", seq(field("key", $["IDENTIFIER"]!), "=", choice("*", $["Expression"]!)), $["Expression"]!),

    IoControlList: ($) => seq("(", $["IoControlItem"]!, repeat(seq(",", $["IoControlItem"]!)), ")"),

    PrintStatement: ($) => seq($["PRINT_KEYWORD"]!, choice("*", $["Expression"]!), repeat(seq(",", $["Expression"]!))),

    WriteStatement: ($) =>
      choice(
        seq($["WRITE_KEYWORD"]!, $["IoControlList"]!),
        seq($["WRITE_KEYWORD"]!, $["IoControlList"]!, $["ExpressionList"]!),
      ),

    ReadStatement: ($) =>
      choice(
        seq($["READ_KEYWORD"]!, $["IoControlList"]!),
        seq($["READ_KEYWORD"]!, $["IoControlList"]!, $["ExpressionList"]!),
        seq($["READ_KEYWORD"]!, choice("*", $["Expression"]!), repeat(seq(",", $["Expression"]!))),
      ),

    OpenStatement: ($) => seq($["OPEN_KEYWORD"]!, "(", optional(field("arguments", $["ArgumentList"]!)), ")"),

    CloseStatement: ($) => seq($["CLOSE_KEYWORD"]!, "(", optional(field("arguments", $["ArgumentList"]!)), ")"),

    FormatItem: ($) =>
      choice($["FormatParenGroup"]!, $["NUMBER"]!, $["STRING"]!, $["IDENTIFIER"]!, "/", ":", "*", "+", "-", ".", ","),

    FormatParenGroup: ($) => seq("(", repeat($["FormatItem"]!), ")"),

    FormatStatement: ($) => seq($["FORMAT_KEYWORD"]!, $["FormatParenGroup"]!),

    ContinueStatement: ($) => $["CONTINUE_KEYWORD"]!,

    SyncAllStatement: ($) =>
      seq($["SYNC_ALL_KW"]!, optional(seq("(", optional(field("stats", $["ArgumentList"]!)), ")"))),

    SyncImagesStatement: ($) =>
      seq(
        $["SYNC_IMAGES_KW"]!,
        "(",
        choice("*", seq("*", ",", field("stats", $["ArgumentList"]!)), field("images", $["ArgumentList"]!)),
        ")",
      ),

    SyncMemoryStatement: ($) =>
      seq($["SYNC_MEMORY_KW"]!, optional(seq("(", optional(field("stats", $["ArgumentList"]!)), ")"))),

    KeywordArgument: ($) =>
      seq(
        field("name", semanticToken("parameter", $["IDENTIFIER"]!)),
        semanticToken("operator", "="),
        field("value", $["SubscriptItem"]!),
      ),

    ArgumentItem: ($) => choice($["KeywordArgument"]!, $["SubscriptItem"]!),

    ArgumentList: ($) => seq($["ArgumentItem"]!, repeat(seq(",", $["ArgumentItem"]!))),

    // ── Expressions ──────────────────────────────────────────────────────────

    Expression: ($) => choice($["BinaryExpression"]!, $["UnaryExpression"]!, $["PrimaryExpression"]!),

    BinaryExpression: ($) =>
      choice(
        prec.left(
          FORTRAN_PREC.OR,
          seq(field("left", $["Expression"]!), $["LOGICAL_OR"]!, field("right", $["Expression"]!)),
        ),
        prec.left(
          FORTRAN_PREC.AND,
          seq(field("left", $["Expression"]!), $["LOGICAL_AND"]!, field("right", $["Expression"]!)),
        ),
        prec.left(
          FORTRAN_PREC.EQUALITY,
          seq(field("left", $["Expression"]!), $["EQUALITY_OP"]!, field("right", $["Expression"]!)),
        ),
        prec.left(
          FORTRAN_PREC.RELATIONAL,
          seq(field("left", $["Expression"]!), $["RELATIONAL_OP"]!, field("right", $["Expression"]!)),
        ),
        prec.left(
          FORTRAN_PREC.CONCAT,
          seq(field("left", $["Expression"]!), $["CONCAT_OP"]!, field("right", $["Expression"]!)),
        ),
        prec.left(
          FORTRAN_PREC.ADDITIVE,
          seq(
            field("left", $["Expression"]!),
            semanticToken("operator", choice("+", "-")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          FORTRAN_PREC.MULTIPLICATIVE,
          seq(
            field("left", $["Expression"]!),
            semanticToken("operator", choice("*", "/")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.right(
          FORTRAN_PREC.POWER,
          seq(field("left", $["Expression"]!), $["POWER_OP"]!, field("right", $["Expression"]!)),
        ),
      ),

    UnaryExpression: ($) =>
      prec(
        FORTRAN_PREC.UNARY,
        seq(
          choice(semanticToken("operator", "+"), semanticToken("operator", "-"), $["LOGICAL_NOT"]!),
          field("operand", $["Expression"]!),
        ),
      ),

    ArrayConstructor: ($) =>
      choice(seq("(/", optional($["ArgumentList"]!), "/)"), seq("[", optional($["ArgumentList"]!), "]")),

    PrimaryExpression: ($) =>
      choice(
        $["StateRef"]!,
        $["PortRef"]!,
        $["ComponentRef"]!,
        $["ArrayOrCallRef"]!,
        $["ArrayConstructor"]!,
        $["SPECIAL_CONSTANT"]!,
        $["NUMBER"]!,
        $["STRING"]!,
        $["BOOLEAN"]!,
        $["IDENTIFIER"]!,
        seq("(", field("expr", $["Expression"]!), ")"),
      ),

    ArrayOrCallRef: ($) =>
      prec(
        FORTRAN_PREC.CALL,
        seq(
          field("callee", choice($["ComponentRef"]!, $["IDENTIFIER"]!)),
          "(",
          optional(field("arguments", $["ArgumentList"]!)),
          ")",
        ),
      ),

    // ── Lexical Terminals ────────────────────────────────────────────────────

    PROGRAM_KEYWORD: () => semanticToken("keyword", /[Pp][Rr][Oo][Gg][Rr][Aa][Mm]/),
    SUBROUTINE_KEYWORD: () => semanticToken("keyword", /[Ss][Uu][Bb][Rr][Oo][Uu][Tt][Ii][Nn][Ee]/),
    FUNCTION_KEYWORD: () => semanticToken("keyword", /[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/),
    MODULE_KEYWORD: () => semanticToken("keyword", /[Mm][Oo][Dd][Uu][Ll][Ee]/),
    SUBMODULE_KEYWORD: () => semanticToken("keyword", /[Ss][Uu][Bb][Mm][Oo][Dd][Uu][Ll][Ee]/),
    MODULE_PROCEDURE_KW: () =>
      semanticToken("keyword", /[Mm][Oo][Dd][Uu][Ll][Ee][ \t]+[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/),
    CONTAINS_KEYWORD: () => semanticToken("keyword", /[Cc][Oo][Nn][Tt][Aa][Ii][Nn][Ss]/),
    PURE_KEYWORD: () => semanticToken("keyword", /[Pp][Uu][Rr][Ee]/),
    ELEMENTAL_KEYWORD: () => semanticToken("keyword", /[Ee][Ll][Ee][Mm][Ee][Nn][Tt][Aa][Ll]/),
    RECURSIVE_KEYWORD: () => semanticToken("keyword", /[Rr][Ee][Cc][Uu][Rr][Ss][Ii][Vv][Ee]/),
    RESULT_KEYWORD: () => semanticToken("keyword", /[Rr][Ee][Ss][Uu][Ll][Tt]/),
    BIND_KEYWORD: () => semanticToken("keyword", /[Bb][Ii][Nn][Dd]/),
    IMPORT_KEYWORD: () => semanticToken("keyword", /[Ii][Mm][Pp][Oo][Rr][Tt]/),
    USE_KEYWORD: () => semanticToken("keyword", /[Uu][Ss][Ee]/),
    ONLY_KEYWORD: () => semanticToken("keyword", /[Oo][Nn][Ll][Yy]/),
    NON_INTRINSIC_KEYWORD: () => semanticToken("keyword", /[Nn][Oo][Nn]_[Ii][Nn][Tt][Rr][Ii][Nn][Ss][Ii][Cc]/),
    ALLOCATE_KEYWORD: () => semanticToken("keyword", /[Aa][Ll][Ll][Oo][Cc][Aa][Tt][Ee]/),
    DEALLOCATE_KEYWORD: () => semanticToken("keyword", /[Dd][Ee][Aa][Ll][Ll][Oo][Cc][Aa][Tt][Ee]/),
    NULLIFY_KEYWORD: () => semanticToken("keyword", /[Nn][Uu][Ll][Ll][Ii][Ff][Yy]/),
    END_KEYWORD: () => semanticToken("keyword", /[Ee][Nn][Dd]/),
    END_PROGRAM_KW: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]+[Pp][Rr][Oo][Gg][Rr][Aa][Mm]/),
    END_SUBROUTINE_KW: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]+[Ss][Uu][Bb][Rr][Oo][Uu][Tt][Ii][Nn][Ee]/),
    END_FUNCTION_KW: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]+[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/),
    END_MODULE_KW: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]+[Mm][Oo][Dd][Uu][Ll][Ee]/),
    END_SUBMODULE_KW: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]+[Ss][Uu][Bb][Mm][Oo][Dd][Uu][Ll][Ee]/),
    END_PROCEDURE_KW: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]+[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/),
    END_TYPE: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Tt][Yy][Pp][Ee](?:[ \t]+[A-Za-z_][A-Za-z0-9_]*)?/),
    END_INTERFACE: () =>
      semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Ii][Nn][Tt][Ee][Rr][Ff][Aa][Cc][Ee](?:[ \t]+[^\n!]*)?/),
    END_SELECT: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Ss][Ee][Ll][Ee][Cc][Tt]/),
    END_WHERE: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Ww][Hh][Ee][Rr][Ee]/),
    END_FORALL: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Ff][Oo][Rr][Aa][Ll][Ll]/),
    END_BLOCK: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Bb][Ll][Oo][Cc][Kk]/),
    END_ASSOCIATE: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Aa][Ss][Ss][Oo][Cc][Ii][Aa][Tt][Ee]/),
    KIND_PREFIX: () => semanticToken("keyword", /(?:[Kk][Ii][Nn][Dd]|[Ll][Ee][Nn])[ \t]*=/),
    IF_KEYWORD: () => semanticToken("keyword", /[Ii][Ff]/),
    THEN_KEYWORD: () => semanticToken("keyword", /[Tt][Hh][Ee][Nn]/),
    END_IF: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Ii][Ff]/),
    ELSE_IF: () => semanticToken("keyword", /[Ee][Ll][Ss][Ee][ \t]*[Ii][Ff]/),
    ELSE_KEYWORD: () => semanticToken("keyword", /[Ee][Ll][Ss][Ee]/),
    SELECT_CASE_KW: () => semanticToken("keyword", /[Ss][Ee][Ll][Ee][Cc][Tt][ \t]*[Cc][Aa][Ss][Ee]/),
    SELECT_TYPE_KW: () => semanticToken("keyword", /[Ss][Ee][Ll][Ee][Cc][Tt][ \t]*[Tt][Yy][Pp][Ee]/),
    TYPE_IS_KW: () => semanticToken("keyword", /[Tt][Yy][Pp][Ee][ \t]+[Ii][Ss]/),
    CLASS_IS_KW: () => semanticToken("keyword", /[Cc][Ll][Aa][Ss][Ss][ \t]+[Ii][Ss]/),
    CLASS_DEFAULT_KW: () => semanticToken("keyword", /[Cc][Ll][Aa][Ss][Ss][ \t]+[Dd][Ee][Ff][Aa][Uu][Ll][Tt]/),
    CASE_KEYWORD: () => semanticToken("keyword", /[Cc][Aa][Ss][Ee]/),
    DEFAULT_KEYWORD: () => semanticToken("keyword", /[Dd][Ee][Ff][Aa][Uu][Ll][Tt]/),
    DO_KEYWORD: () => semanticToken("keyword", /[Dd][Oo]/),
    WHILE_KEYWORD: () => semanticToken("keyword", /[Ww][Hh][Ii][Ll][Ee]/),
    CONCURRENT_KEYWORD: () => semanticToken("keyword", /[Cc][Oo][Nn][Cc][Uu][Rr][Rr][Ee][Nn][Tt]/),
    END_DO: () => semanticToken("keyword", /[Ee][Nn][Dd][ \t]*[Dd][Oo]/),
    WHERE_KEYWORD: () => semanticToken("keyword", /[Ww][Hh][Ee][Rr][Ee]/),
    ELSEWHERE_KEYWORD: () => semanticToken("keyword", /[Ee][Ll][Ss][Ee][ \t]*[Ww][Hh][Ee][Rr][Ee]/),
    FORALL_KEYWORD: () => semanticToken("keyword", /[Ff][Oo][Rr][Aa][Ll][Ll]/),
    BLOCK_KEYWORD: () => semanticToken("keyword", /[Bb][Ll][Oo][Cc][Kk]/),
    ASSOCIATE_KEYWORD: () => semanticToken("keyword", /[Aa][Ss][Ss][Oo][Cc][Ii][Aa][Tt][Ee]/),
    INTERFACE_KEYWORD: () => semanticToken("keyword", /[Ii][Nn][Tt][Ee][Rr][Ff][Aa][Cc][Ee]/),
    PROCEDURE_KEYWORD: () => semanticToken("keyword", /[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/),
    GENERIC_KEYWORD: () => semanticToken("keyword", /[Gg][Ee][Nn][Ee][Rr][Ii][Cc]/),
    PASS_KEYWORD: () => semanticToken("keyword", /[Pp][Aa][Ss][Ss]/),
    NOPASS_KEYWORD: () => semanticToken("keyword", /[Nn][Oo][Pp][Aa][Ss][Ss]/),
    DEFERRED_KEYWORD: () => semanticToken("keyword", /[Dd][Ee][Ff][Ee][Rr][Rr][Ee][Dd]/),
    NON_OVERRIDABLE_KEYWORD: () =>
      semanticToken("keyword", /[Nn][Oo][Nn]_[Oo][Vv][Ee][Rr][Rr][Ii][Dd][Aa][Bb][Ll][Ee]/),
    FINAL_KEYWORD: () => semanticToken("keyword", /[Ff][Ii][Nn][Aa][Ll]/),
    OPERATOR_KEYWORD: () => semanticToken("keyword", /[Oo][Pp][Ee][Rr][Aa][Tt][Oo][Rr]/),
    ASSIGNMENT_KEYWORD: () => semanticToken("keyword", /[Aa][Ss][Ss][Ii][Gg][Nn][Mm][Ee][Nn][Tt]/),
    TYPE_KEYWORD: () => semanticToken("keyword", /[Tt][Yy][Pp][Ee]/),
    CLASS_KEYWORD: () => semanticToken("keyword", /[Cc][Ll][Aa][Ss][Ss]/),
    ABSTRACT_KEYWORD: () => semanticToken("keyword", /[Aa][Bb][Ss][Tt][Rr][Aa][Cc][Tt]/),
    EXTENDS_KEYWORD: () => semanticToken("keyword", /[Ee][Xx][Tt][Ee][Nn][Dd][Ss]/),
    CODIMENSION_KEYWORD: () => semanticToken("keyword", /[Cc][Oo][Dd][Ii][Mm][Ee][Nn][Ss][Ii][Oo][Nn]/),
    SYNC_ALL_KW: () => semanticToken("keyword", /[Ss][Yy][Nn][Cc][ \t]+[Aa][Ll][Ll]/),
    SYNC_IMAGES_KW: () => semanticToken("keyword", /[Ss][Yy][Nn][Cc][ \t]+[Ii][Mm][Aa][Gg][Ee][Ss]/),
    SYNC_MEMORY_KW: () => semanticToken("keyword", /[Ss][Yy][Nn][Cc][ \t]+[Mm][Ee][Mm][Oo][Rr][Yy]/),
    CALL_KEYWORD: () => semanticToken("keyword", /[Cc][Aa][Ll][Ll]/),
    RETURN_KEYWORD: () => semanticToken("keyword", /[Rr][Ee][Tt][Uu][Rr][Nn]/),
    CONTINUE_KEYWORD: () => semanticToken("keyword", /[Cc][Oo][Nn][Tt][Ii][Nn][Uu][Ee]/),
    STOP_KEYWORD: () => semanticToken("keyword", /[Ss][Tt][Oo][Pp]/),
    PAUSE_KEYWORD: () => semanticToken("keyword", /[Pp][Aa][Uu][Ss][Ee]/),
    EXIT_KEYWORD: () => semanticToken("keyword", /[Ee][Xx][Ii][Tt]/),
    CYCLE_KEYWORD: () => semanticToken("keyword", /[Cc][Yy][Cc][Ll][Ee]/),
    GOTO_KEYWORD: () => semanticToken("keyword", /(?:[Gg][Oo][ \t]*[Tt][Oo]|[Gg][Oo][Tt][Oo])/),
    PRINT_KEYWORD: () => semanticToken("keyword", /[Pp][Rr][Ii][Nn][Tt]/),
    WRITE_KEYWORD: () => semanticToken("keyword", /[Ww][Rr][Ii][Tt][Ee]/),
    READ_KEYWORD: () => semanticToken("keyword", /[Rr][Ee][Aa][Dd]/),
    OPEN_KEYWORD: () => semanticToken("keyword", /[Oo][Pp][Ee][Nn]/),
    CLOSE_KEYWORD: () => semanticToken("keyword", /[Cc][Ll][Oo][Ss][Ee]/),
    FORMAT_KEYWORD: () => semanticToken("keyword", /[Ff][Oo][Rr][Mm][Aa][Tt]/),
    COMMON_KEYWORD: () => semanticToken("keyword", /[Cc][Oo][Mm][Mm][Oo][Nn]/),
    EQUIVALENCE_KEYWORD: () => semanticToken("keyword", /[Ee][Qq][Uu][Ii][Vv][Aa][Ll][Ee][Nn][Cc][Ee]/),
    DATA_KEYWORD: () => semanticToken("keyword", /[Dd][Aa][Tt][Aa]/),
    PARAMETER_KEYWORD: () => semanticToken("keyword", /[Pp][Aa][Rr][Aa][Mm][Ee][Tt][Ee][Rr]/),
    DIMENSION_KEYWORD: () => semanticToken("keyword", /[Dd][Ii][Mm][Ee][Nn][Ss][Ii][Oo][Nn]/),
    IMPLICIT_KEYWORD: () => semanticToken("keyword", /[Ii][Mm][Pp][Ll][Ii][Cc][Ii][Tt]/),
    NONE_KEYWORD: () => semanticToken("keyword", /[Nn][Oo][Nn][Ee]/),
    INTENT_KEYWORD: () => semanticToken("keyword", /[Ii][Nn][Tt][Ee][Nn][Tt]/),
    INTENT_SPEC: () => semanticToken("keyword", /(?:[Ii][Nn][ \t]*[Oo][Uu][Tt]|[Ii][Nn]|[Oo][Uu][Tt])/),
    SAVE_KEYWORD: () => semanticToken("keyword", /[Ss][Aa][Vv][Ee]/),
    ALLOCATABLE_KEYWORD: () => semanticToken("keyword", /[Aa][Ll][Ll][Oo][Cc][Aa][Tt][Aa][Bb][Ll][Ee]/),
    OPTIONAL_KEYWORD: () => semanticToken("keyword", /[Oo][Pp][Tt][Ii][Oo][Nn][Aa][Ll]/),
    VALUE_KEYWORD: () => semanticToken("keyword", /[Vv][Aa][Ll][Uu][Ee]/),
    POINTER_KEYWORD: () => semanticToken("keyword", /[Pp][Oo][Ii][Nn][Tt][Ee][Rr]/),
    TARGET_KEYWORD: () => semanticToken("keyword", /[Tt][Aa][Rr][Gg][Ee][Tt]/),
    PROTECTED_KEYWORD: () => semanticToken("keyword", /[Pp][Rr][Oo][Tt][Ee][Cc][Tt][Ee][Dd]/),
    VOLATILE_KEYWORD: () => semanticToken("keyword", /[Vv][Oo][Ll][Aa][Tt][Ii][Ll][Ee]/),
    CONTIGUOUS_KEYWORD: () => semanticToken("keyword", /[Cc][Oo][Nn][Tt][Ii][Gg][Uu][Oo][Uu][Ss]/),
    PUBLIC_KEYWORD: () => semanticToken("keyword", /[Pp][Uu][Bb][Ll][Ii][Cc]/),
    PRIVATE_KEYWORD: () => semanticToken("keyword", /[Pp][Rr][Ii][Vv][Aa][Tt][Ee]/),
    EXTERNAL_KEYWORD: () => semanticToken("keyword", /[Ee][Xx][Tt][Ee][Rr][Nn][Aa][Ll]/),
    INTRINSIC_KEYWORD: () => semanticToken("keyword", /[Ii][Nn][Tt][Rr][Ii][Nn][Ss][Ii][Cc]/),

    TYPE_SPECIFIER: () =>
      semanticToken(
        "type",
        /(?:[Rr][Ee][Aa][Ll]|[Ii][Nn][Tt][Ee][Gg][Ee][Rr]|[Dd][Oo][Uu][Bb][Ll][Ee][ \t]+[Pp][Rr][Ee][Cc][Ii][Ss][Ii][Oo][Nn]|[Ll][Oo][Gg][Ii][Cc][Aa][Ll]|[Cc][Oo][Mm][Pp][Ll][Ee][Xx]|[Cc][Hh][Aa][Rr][Aa][Cc][Tt][Ee][Rr])/,
      ),

    STATE_ARRAY: () => semanticToken("variable", /(?:[Ss][Tt][Oo][Rr][Ff]|[Ss][Tt][Oo][Rr][Ii])/),

    SPECIAL_CONSTANT: () =>
      semanticToken("keyword", /(?:[Tt][Ii][Mm][Ee]|[Dd][Ee][Ll][Tt]|[Ff][Ii][Rr][Ss][Tt][Ss][Tt][Ee][Pp])/),

    LOGICAL_OR: () => prec(FORTRAN_PREC.OR, semanticToken("operator", /(?:\.[Oo][Rr]\.|\|\|)/)),
    LOGICAL_AND: () => prec(FORTRAN_PREC.AND, semanticToken("operator", /(?:\.[Aa][Nn][Dd]\.|&&)/)),
    EQUALITY_OP: () =>
      prec(FORTRAN_PREC.EQUALITY, semanticToken("operator", /(?:\.[Ee][Qq]\.|\.[Nn][Ee]\.|==|\/=|!=)/)),
    RELATIONAL_OP: () =>
      prec(
        FORTRAN_PREC.RELATIONAL,
        semanticToken("operator", /(?:\.[Ll][Tt]\.|\.[Ll][Ee]\.|\.[Gg][Tt]\.|\.[Gg][Ee]\.|<=|>=|<|>)/),
      ),
    LOGICAL_NOT: () => prec(FORTRAN_PREC.NOT, semanticToken("operator", /(?:\.[Nn][Oo][Tt]\.|!)/)),
    CONCAT_OP: () => prec(FORTRAN_PREC.CONCAT, semanticToken("operator", /\/\//)),
    POWER_OP: () => prec(FORTRAN_PREC.POWER, semanticToken("operator", /(?:\*\*|\^)/)),

    IDENTIFIER: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),

    PORT_IDENTIFIER: () => semanticToken("parameter", /\$[A-Za-z_][A-Za-z0-9_]*/),

    DIM_DIRECTIVE: () => semanticToken("macro", /\$#DIM\([A-Za-z_][A-Za-z0-9_]*\)/),

    NUMBER: () =>
      semanticToken("number", /(?:\d+\.?\d*|\.\d+)(?:[eEdDqQ][+-]?\d+)?(?:_(?:[A-Za-z_][A-Za-z0-9_]*|\d+))?/),

    STRING: () => semanticToken("string", /'([^']|'')*'|"([^"]|"")*"/),

    BOOLEAN: () => semanticToken("keyword", /\.(?:TRUE|FALSE|true|false)\./),
  },
});

export default fortranLanguage;
