// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/verilog-a — Language Definition.
 *
 * Registers Verilog-A / Verilog-AMS (.va, .vams) file extensions, pre-flight linting,
 * DAE lowering, Modelica projection, and SPICE export actions.
 */

import {
  choice,
  field,
  language,
  optional,
  prec,
  repeat,
  semanticToken,
  seq,
  type ActionExecutionContext,
  type RuleLike,
} from "@modelscript/dsl";
import { lowerVerilogAToDae } from "./dae/verilog-a-to-dae.js";
import { indexVerilogAFile } from "./indexing.js";
import { lintVerilogA } from "./lints/rules.js";
import { parseVerilogA } from "./parser/verilog-a-parser.js";
import { verilogAToModelica } from "./projections/verilog-a-to-modelica.js";
import { verilogAToSpice } from "./projections/verilog-a-to-spice.js";
import { verilogAPolyglotConfig } from "./tgg/index.js";

function rule($: Record<string, RuleLike<string>>, name: string): RuleLike<string> {
  const r = $[name];
  if (!r) throw new Error(`Missing grammar rule: ${name}`);
  return r;
}

export const verilogALanguage = language({
  polyglot: verilogAPolyglotConfig,
  name: "verilog-a",
  fileExtensions: [".va", ".vams"],
  maturity: "experimental",
  indexing: {
    indexFile: indexVerilogAFile,
  },
  lsp: {
    fileExtensions: [".va", ".vams"],
  },
  ui: {
    stencils: [
      { label: "Resistor", snippet: "R_new n1 n2 1k\n" },
      { label: "Capacitor", snippet: "C_new n2 0 10n\n" },
      { label: "Inductor", snippet: "L_new n1 n2 1m\n" },
      { label: "Voltage Source", snippet: "V_new in 0 DC 5.0\n" },
    ],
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
        id: "verilogAToDae",
        label: "Lower Verilog-A to DAE Arena",
        shortLabel: "Lower Verilog-A",
        tooltip: "Lower Verilog-A to DAE Arena",
        icon: "stack",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 20,
        actionId: "verilog_a_to_dae",
      },
      {
        id: "verilogAToModelica",
        label: "Export to Modelica 3.x",
        shortLabel: "Export to",
        tooltip: "Export to Modelica 3.x",
        icon: "export",
        views: ["code", "diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 30,
        actionId: "verilog_a_to_modelica",
      },
      {
        id: "verilogAToSpice",
        label: "Export to SPICE Subcircuit",
        shortLabel: "Export to",
        tooltip: "Export to SPICE Subcircuit",
        icon: "tools",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "verilog_a_to_spice",
      },
      {
        id: "verilogALint",
        label: "Lint Verilog-A Model",
        shortLabel: "Lint Verilog-A",
        tooltip: "Lint Verilog-A Model",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "verilog_a_lint",
      },
    ],
  },
  extras: ($) => [/[ \t\r\n]+/, semanticToken("comment", rule($, "Comment"))],

  rules: {
    Root: ($) =>
      repeat(
        choice(
          rule($, "IncludeDirective"),
          rule($, "DefineDirective"),
          rule($, "NatureDecl"),
          rule($, "DisciplineDecl"),
          rule($, "ModuleDecl"),
        ),
      ),

    IncludeDirective: ($) => seq(semanticToken("macro", "`include"), rule($, "StringLiteral")),
    DefineDirective: ($) =>
      seq(
        semanticToken("macro", "`define"),
        field("name", semanticToken("macro", rule($, "Identifier"), ["declaration"])),
        rule($, "Expr"),
      ),

    NatureDecl: ($) =>
      seq(
        semanticToken("keyword", "nature"),
        field("name", semanticToken("type", rule($, "Identifier"), ["declaration"])),
        ";",
        repeat(rule($, "NatureAttr")),
        semanticToken("keyword", "endnature"),
      ),

    NatureAttr: ($) =>
      seq(
        field("key", semanticToken("property", rule($, "Identifier"))),
        semanticToken("operator", "="),
        field("value", choice(rule($, "StringLiteral"), rule($, "NumberLiteral"), rule($, "Identifier"))),
        ";",
      ),

    DisciplineDecl: ($) =>
      seq(
        semanticToken("keyword", "discipline"),
        field("name", semanticToken("type", rule($, "Identifier"), ["declaration"])),
        ";",
        repeat(rule($, "DisciplineAttr")),
        semanticToken("keyword", "enddiscipline"),
      ),

    DisciplineAttr: ($) =>
      seq(
        semanticToken("keyword", choice("potential", "flow", "domain")),
        field("value", semanticToken("type", rule($, "Identifier"))),
        ";",
      ),

    ModuleDecl: ($) =>
      seq(
        semanticToken("keyword", "module"),
        field("name", semanticToken("class", rule($, "Identifier"), ["declaration"])),
        optional(seq("(", optional(rule($, "PortList")), ")")),
        ";",
        repeat(rule($, "ModuleItem")),
        semanticToken("keyword", "endmodule"),
      ),

    PortList: ($) =>
      seq(
        semanticToken("parameter", rule($, "Identifier"), ["declaration"]),
        repeat(seq(",", semanticToken("parameter", rule($, "Identifier"), ["declaration"]))),
      ),

    ModuleItem: ($) =>
      choice(
        rule($, "PortDirectionDecl"),
        rule($, "DisciplineNetDecl"),
        rule($, "ParameterDecl"),
        rule($, "VarDecl"),
        rule($, "AnalogBlock"),
      ),

    PortDirectionDecl: ($) =>
      seq(semanticToken("keyword", choice("inout", "input", "output")), rule($, "IdentList"), ";"),

    DisciplineNetDecl: ($) =>
      seq(
        semanticToken("type", choice("electrical", "thermal", "magnetic", "rotational", "kinematic", "ground")),
        rule($, "IdentList"),
        ";",
      ),

    ParameterDecl: ($) =>
      seq(
        semanticToken("keyword", "parameter"),
        optional(rule($, "TypeSpec")),
        field("name", semanticToken("parameter", rule($, "Identifier"), ["declaration"])),
        optional(seq(semanticToken("operator", "="), rule($, "Expr"))),
        optional(rule($, "RangeSpec")),
        ";",
      ),

    VarDecl: ($) => seq(rule($, "TypeSpec"), rule($, "IdentList"), ";"),

    IdentList: ($) =>
      seq(
        semanticToken("variable", rule($, "Identifier"), ["declaration"]),
        repeat(seq(",", semanticToken("variable", rule($, "Identifier"), ["declaration"]))),
      ),

    TypeSpec: () => semanticToken("type", choice("real", "integer", "string")),

    RangeSpec: ($) =>
      seq(
        semanticToken("keyword", "from"),
        choice("(", "["),
        choice(rule($, "Expr"), semanticToken("keyword", "inf")),
        ":",
        choice(rule($, "Expr"), semanticToken("keyword", "inf")),
        choice(")", "]"),
      ),

    AnalogBlock: ($) => seq(semanticToken("keyword", "analog"), rule($, "Statement")),

    Statement: ($) =>
      choice(
        rule($, "BlockStatement"),
        rule($, "IfStatement"),
        rule($, "WhileStatement"),
        rule($, "ContributionStmt"),
        rule($, "AssignStmt"),
        rule($, "ExprStmt"),
      ),

    BlockStatement: ($) =>
      seq(semanticToken("keyword", "begin"), repeat(rule($, "Statement")), semanticToken("keyword", "end")),

    IfStatement: ($) =>
      choice(
        prec(1, seq(semanticToken("keyword", "if"), "(", rule($, "Expr"), ")", rule($, "Statement"))),
        prec.right(
          2,
          seq(
            semanticToken("keyword", "if"),
            "(",
            rule($, "Expr"),
            ")",
            rule($, "Statement"),
            semanticToken("keyword", "else"),
            rule($, "Statement"),
          ),
        ),
      ),

    WhileStatement: ($) => seq(semanticToken("keyword", "while"), "(", rule($, "Expr"), ")", rule($, "Statement")),

    ContributionStmt: ($) => seq(rule($, "Expr"), semanticToken("operator", "<+"), rule($, "Expr"), ";"),
    AssignStmt: ($) => seq(rule($, "Expr"), semanticToken("operator", "="), rule($, "Expr"), ";"),
    ExprStmt: ($) => seq(rule($, "Expr"), ";"),

    ArgList: ($) => seq(rule($, "Expr"), repeat(seq(",", rule($, "Expr")))),

    Expr: ($) =>
      choice(
        rule($, "BinaryExpr"),
        rule($, "UnaryExpr"),
        rule($, "CallExpr"),
        rule($, "ParenExpr"),
        rule($, "NumberLiteral"),
        rule($, "StringLiteral"),
        rule($, "SystemIdent"),
        rule($, "MacroRef"),
        rule($, "Identifier"),
      ),

    BinaryExpr: ($) =>
      choice(
        prec.left(2, seq(rule($, "Expr"), semanticToken("operator", choice("||", "&&")), rule($, "Expr"))),
        prec.left(
          3,
          seq(rule($, "Expr"), semanticToken("operator", choice("==", "!=", "<", "<=", ">", ">=")), rule($, "Expr")),
        ),
        prec.left(4, seq(rule($, "Expr"), semanticToken("operator", choice("+", "-")), rule($, "Expr"))),
        prec.left(5, seq(rule($, "Expr"), semanticToken("operator", choice("*", "/")), rule($, "Expr"))),
      ),

    UnaryExpr: ($) => prec(6, seq(semanticToken("operator", choice("+", "-", "!")), rule($, "Expr"))),

    CallExpr: ($) =>
      prec(7, seq(semanticToken("function", rule($, "Identifier")), "(", optional(rule($, "ArgList")), ")")),
    ParenExpr: ($) => seq("(", rule($, "Expr"), ")"),

    SystemIdent: () => semanticToken("macro", /\$[A-Za-z_][A-Za-z0-9_]*/),
    MacroRef: () => semanticToken("macro", /`[A-Za-z_][A-Za-z0-9_]*/),
    Identifier: () => semanticToken("variable", /[A-Za-z_][A-Za-z0-9_]*/),
    NumberLiteral: () =>
      semanticToken("number", /(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?/),
    StringLiteral: () => semanticToken("string", /"[^"\\]*(?:\\.[^"\\]*)*"/),
    Comment: () => semanticToken("comment", /\/\/[^\r\n]*|\/\*([^*]|\*+[^*/])*\*+\//),
  },

  actions: [
    {
      id: "verilog_a_lint",
      title: "Lint Verilog-A Model",
      description: "Runs pre-flight analog device modeling and numerical convergence checks.",
      category: "verify",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const doc = parseVerilogA(text);
        return lintVerilogA(doc);
      },
    },
    {
      id: "verilog_a_to_dae",
      title: "Lower Verilog-A to DAE Arena",
      description: "Lowers continuous analog equations into ModelScript's linear-memory DAEBuilder.",
      category: "transform",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const doc = parseVerilogA(text);
        const mod = doc.modules[0];
        if (!mod) return { error: "No modules found." };
        const arena = lowerVerilogAToDae(mod);
        return {
          title: mod.name,
          variableCount: arena.getVarCount(),
          equationCount: arena.getEqCount(),
        };
      },
    },
    {
      id: "verilog_a_to_modelica",
      title: "Export to Modelica 3.x",
      description: "Translates Verilog-A compact model into acausal Modelica electrical component.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const doc = parseVerilogA(text);
        const mod = doc.modules[0];
        if (!mod) return "";
        return verilogAToModelica(mod);
      },
    },
    {
      id: "verilog_a_to_spice",
      title: "Export to SPICE Subcircuit",
      description: "Translates Verilog-A compact model into SPICE .SUBCKT with non-linear B-sources.",
      category: "export",
      execute: async (context: ActionExecutionContext) => {
        const text = context.documentText || "";
        const doc = parseVerilogA(text);
        const mod = doc.modules[0];
        if (!mod) return "";
        return verilogAToSpice(mod);
      },
    },
  ],
});
