// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module language
 *
 * Declarative Modelica 3.x language definition (`modelicaLanguage`) built with
 * `@modelscript/dsl`.
 *
 * Defines:
 * - Editor/CLI actions (`flatten`, `simulate`, `export_fmu`, `compile_wasm`, `analyze_blt`, `query`, `parse`)
 * - Model Context Protocol (MCP) tools, resources, and prompt templates
 * - Native WebAssembly GLR parser grammar rules (MLS Appendix A), operator precedences, and lexical tokens
 * - LSP folding, outline, semantic tokens, and custom request handlers (`getCadComponents`, `exportShapeToStep`, `flattenStudy`)
 * - Declarative symbol indexing (`Class`, `Component`, `Extends`, `ConnectEquation`, `Import`)
 * - Compiler lints (`allModelicaLints`), analytical domains (DAE, simulation, OWL2RL reasoner, Salsa workspace, octagon bounds), and schematic diagram layout rules
 * - Triple Graph Grammar (TGG) bidirectional synchronization rules between Modelica, SysML v2, OWL2, and CSV
 */

import type { CodeGraph, LanguageRequestContext, u16, u32 } from "@modelscript/dsl";
import { choice, domain, field, language, optional, prec, repeat, semanticToken, seq, token } from "@modelscript/dsl";
import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import { getDottedVariableType, getVariableTypeInClass } from "./lints/helpers.js";
import { allModelicaLints } from "./lints/index.js";
import { modelicaPolyglotConfig } from "./tgg/modelica-rules.js";
import { modelicaWriteback } from "./writeback.js";

export { allModelicaLints, modelicaWriteback };

interface OpenDocumentLike {
  uri: string;
  getText?: (() => string) | undefined;
}

interface DocumentCollectionLike {
  get?: ((uri: string) => OpenDocumentLike | undefined) | undefined;
  all?: (() => OpenDocumentLike[]) | undefined;
  values?: (() => Iterable<OpenDocumentLike>) | undefined;
}

interface ModelicaLspRequestContext extends LanguageRequestContext {
  parserService?: { sharedContext?: unknown } | undefined;
  documentManager?: { documents?: DocumentCollectionLike | undefined } | undefined;
  documents?: DocumentCollectionLike | undefined;
  workspaceManager?:
    | {
        unifiedWorkspace?:
          | {
              getIndex?: () => {
                symbols: Map<
                  number,
                  SymbolEntry & { classPrefix?: string | undefined; qualifiedName?: string | undefined }
                >;
              } | null;
            }
          | undefined;
        resolveModelicaClassInstance?: (uri: string, className: string) => { symbolId: number } | null | undefined;
        getQueryEngine?: (lang: string) => { toQueryDB: () => QueryDB } | null | undefined;
      }
    | undefined;
}

/**
 * Operator precedence levels for the flattened Modelica expression grammar (per MLS §3.2).
 * Higher numeric values bind more tightly.
 */
const PRECEDENCE = {
  /** Conditional `if ... then ... else ...` expression (lowest precedence). */
  if_exp: 1,
  /** Range constructor `start : [step :] stop`. */
  range: 2,
  /** Logical disjunction `or`. */
  or: 3,
  /** Logical conjunction `and`. */
  and: 4,
  /** Logical negation `not`. */
  not: 5,
  /** Relational operators (`<`, `<=`, `>`, `>=`, `==`, `<>`). */
  relational: 6,
  /** Additive binary operators (`+`, `-`, `.+`, `.-`). */
  add: 7,
  /** Multiplicative binary operators (`*`, `/`, `.*`, `./`). */
  mul: 8,
  /** Unary sign operators (`+`, `-`, `.+`, `.-`). */
  unary: 9,
  /** Exponentiation operators (`^`, `.^`, right-associative). */
  exp: 10,
  /** Postfix matrix transpose operator (`'`, highest precedence). */
  postfix_transpose: 11,
};

/**
 * Complete `@modelscript/dsl` language specification for Modelica 3.x (`.mo`).
 *
 * Used by `buildParser` to compile the native WebAssembly GLR parser (`parser.wasm`)
 * and by the LSP, IDE, MCP server, and polyglot TGG engine at runtime.
 */
export const modelicaLanguage = language({
  name: "Modelica",
  maturity: "beta",

  // ── AST-to-Source Writeback Rules ───────────────────────────────────────
  writeback: modelicaWriteback,

  ui: {
    panels: [
      {
        id: "modelicaStudio",
        viewType: "modelscript.modelicaStudio",
        title: "Modelica Studio",
        shortTitle: "Modelica",
        selector: ["*.mo"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/ModelicaPanel.tsx",
        artifactViewTypes: ["modelica", "mo"],
      },
    ],
    stencils: [
      {
        label: "Resistor",
        className: "Modelica.Electrical.Analog.Basic.Resistor",
        snippet: "  Modelica.Electrical.Analog.Basic.Resistor R_new(R=100);\n",
      },
      {
        label: "Capacitor",
        className: "Modelica.Electrical.Analog.Basic.Capacitor",
        snippet: "  Modelica.Electrical.Analog.Basic.Capacitor C_new(C=1e-3);\n",
      },
      {
        label: "Inductor",
        className: "Modelica.Electrical.Analog.Basic.Inductor",
        snippet: "  Modelica.Electrical.Analog.Basic.Inductor L_new(L=0.1);\n",
      },
      {
        label: "Ground",
        className: "Modelica.Electrical.Analog.Basic.Ground",
        snippet: "  Modelica.Electrical.Analog.Basic.Ground G_new;\n",
      },
      {
        label: "Constant",
        className: "Modelica.Blocks.Sources.Constant",
        snippet: "  Modelica.Blocks.Sources.Constant const_new(k=1.0);\n",
      },
      {
        label: "Integrator",
        className: "Modelica.Blocks.Continuous.Integrator",
        snippet: "  Modelica.Blocks.Continuous.Integrator integ_new(k=1.0);\n",
      },
      {
        label: "3D Shape",
        className: "Modelica.Mechanics.MultiBody.Visualizers.FixedShape",
        snippet:
          '  Modelica.Mechanics.MultiBody.Visualizers.FixedShape shape_new(shapeType="box", length=1.0, width=0.2, height=0.2, color={0, 128, 255});\n',
      },
      {
        label: "3D Arrow",
        className: "Modelica.Mechanics.MultiBody.Visualizers.SignalArrow",
        snippet:
          "  Modelica.Mechanics.MultiBody.Visualizers.SignalArrow arrow_new(diameter=0.04, color={255, 80, 0});\n",
      },
      {
        label: "3D Torus",
        className: "Modelica.Mechanics.MultiBody.Visualizers.Torus",
        snippet: "  Modelica.Mechanics.MultiBody.Visualizers.Torus torus_new(ri=0.5, ro=0.1, color={0, 180, 120});\n",
      },
    ],
    toolbarButtons: [
      {
        id: "autoLayout",
        label: "Auto-Layout Diagram",
        tooltip: "Re-run automatic schematic layout on the current diagram",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        command: "editor:autoLayout",
      },
      {
        id: "addIconRect",
        label: "Add Rectangle",
        shortLabel: "Rect",
        tooltip: "Add Rectangle to Icon",
        icon: "image",
        iconSvg:
          '<rect x="2.25" y="3.5" width="11.5" height="9" rx="1.4" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35"/>',
        views: ["icon"],
        targets: ["editor"],
        placement: "primary",
        order: 11,
        shortcut: "R",
        command: "editor:addIconPrimitive:rect",
      },
      {
        id: "addIconEllipse",
        label: "Add Ellipse",
        shortLabel: "Ellipse",
        tooltip: "Add Ellipse to Icon",
        icon: "image",
        iconSvg:
          '<ellipse cx="8" cy="8" rx="5.75" ry="4.75" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35"/>',
        views: ["icon"],
        targets: ["editor"],
        placement: "primary",
        order: 12,
        shortcut: "O",
        command: "editor:addIconPrimitive:ellipse",
      },
      {
        id: "addIconLine",
        label: "Add Line",
        shortLabel: "Line",
        tooltip: "Add Line to Icon",
        icon: "image",
        iconSvg:
          '<line x1="3" y1="13" x2="13" y2="3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="3" cy="13" r="1.4" fill="currentColor"/><circle cx="13" cy="3" r="1.4" fill="currentColor"/>',
        views: ["icon"],
        targets: ["editor"],
        placement: "primary",
        order: 13,
        shortcut: "L",
        command: "editor:addIconPrimitive:line",
      },
      {
        id: "addIconPolygon",
        label: "Add Polygon",
        shortLabel: "Polygon",
        tooltip: "Add Polygon to Icon",
        icon: "image",
        iconSvg:
          '<polygon points="8,2.4 13.5,12.6 2.5,12.6" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/><circle cx="8" cy="2.4" r="1.15" fill="currentColor"/><circle cx="13.5" cy="12.6" r="1.15" fill="currentColor"/><circle cx="2.5" cy="12.6" r="1.15" fill="currentColor"/>',
        views: ["icon"],
        targets: ["editor"],
        placement: "primary",
        order: 14,
        shortcut: "P",
        command: "editor:addIconPrimitive:polygon",
      },
      {
        id: "addIconText",
        label: "Add Text",
        shortLabel: "Text",
        tooltip: "Add Text (%name) to Icon",
        icon: "image",
        iconSvg:
          '<path d="M3.2 4V3h9.6v1M8 3v10M5.8 13h4.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
        views: ["icon"],
        targets: ["editor"],
        placement: "primary",
        order: 15,
        shortcut: "T",
        command: "editor:addIconPrimitive:text",
      },
      {
        id: "deleteIconPrimitive",
        label: "Delete Selected Shape",
        shortLabel: "Delete",
        tooltip: "Delete the selected icon shape",
        icon: "tools",
        iconSvg:
          '<path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5v8h6v-8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>',
        views: ["icon"],
        targets: ["editor"],
        placement: "overflow",
        order: 16,
        command: "editor:deleteIconPrimitive",
      },
      {
        id: "bringIconForward",
        label: "Bring Shape Forward",
        shortLabel: "Forward",
        tooltip: "Move the selected icon shape forward in draw order",
        icon: "layers",
        views: ["icon"],
        targets: ["editor"],
        placement: "overflow",
        order: 17,
        command: "editor:reorderIconPrimitive:forward",
      },
      {
        id: "sendIconBackward",
        label: "Send Shape Backward",
        shortLabel: "Backward",
        tooltip: "Move the selected icon shape backward in draw order",
        icon: "layers",
        views: ["icon"],
        targets: ["editor"],
        placement: "overflow",
        order: 18,
        command: "editor:reorderIconPrimitive:backward",
      },
      {
        id: "flatten",
        label: "Flatten Model to DAE",
        shortLabel: "Flatten",
        tooltip: "Flatten the active Modelica class into its DAE equations",
        icon: "stack",
        views: ["code", "inspector"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 20,
        actionId: "flatten",
        command: "editor:flatten",
      },
      {
        id: "runLints",
        label: "Run Formal & Compiler Lints",
        tooltip: "Run on-demand formal verification and CST compiler lints",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        command: "editor:runLints",
      },
      {
        id: "exportFmu",
        label: "Export FMU (FMI 2.0 / 3.0)",
        shortLabel: "FMU",
        tooltip: "Export FMU (FMI 2.0 / 3.0)",
        icon: "export",
        views: ["diagram", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 25,
        actionId: "export_fmu",
      },
      {
        id: "analyzeBlt",
        label: "Analyze BLT Structure",
        shortLabel: "BLT",
        tooltip: "Analyze BLT Structure",
        icon: "layers",
        views: ["inspector", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 26,
        actionId: "analyze_blt",
      },
    ],
  },

  // ── IDE & CLI Actions ───────────────────────────────────────────────────
  actions: [
    {
      id: "flatten",
      title: "Flatten Model to DAE",
      description: "Flattens a Modelica model or component into its lower-level DAE equation representation.",
      category: "transform",
      inputs: {
        name: { type: "string", description: "Fully qualified Modelica class name" },
      },
      ui: {
        editorTitle: {
          icon: "$(symbol-structure)",
          group: "navigation@2",
        },
        editorContextMenu: {
          group: "1_transform",
        },
        explorerContextMenu: {
          group: "modelscript_convert@0",
        },
        languageModelTool: {
          name: "modelscript_flatten",
          displayName: "Flatten Modelica Model to DAE",
          modelDescription: "Flattens a Modelica model or component into its lower-level DAE equation representation.",
        },
      },
    },
    {
      id: "simulate",
      title: "Simulate Model",
      description: "Flattens and simulates a Modelica model, returning time-series results.",
      category: "simulate",
      inputs: {
        name: { type: "string", description: "Fully qualified Modelica class name" },
        startTime: { type: "number", description: "Simulation start time in seconds", default: 0 },
        stopTime: { type: "number", description: "Simulation stop time in seconds", default: 10 },
        interval: { type: "number", description: "Output interval" },
        solver: {
          type: "string",
          description: "Numerical ODE solver",
          enum: ["rk4", "dopri5", "bdf", "auto"],
          default: "dopri5",
        },
        format: {
          type: "string",
          description: "Output format ('json' or 'csv')",
          enum: ["json", "csv"],
          default: "json",
        },
      },
      ui: {
        editorTitle: {
          icon: "$(play)",
          group: "navigation@1",
        },
        editorContextMenu: {
          group: "1_run",
        },
        explorerContextMenu: {
          group: "modelscript_run@0",
        },
        keybinding: {
          key: "f5",
        },
        languageModelTool: {
          name: "modelscript_simulate",
          displayName: "Simulate Modelica Model",
          modelDescription:
            "Flattens and simulates a Modelica model with initial conditions and numerical integration.",
        },
      },
    },
    {
      id: "export_fmu",
      title: "Export FMU (FMI 2.0 / 3.0)",
      description: "Exports a Modelica model as a Functional Mock-up Unit (FMU).",
      category: "export",
      inputs: {
        name: { type: "string", description: "Fully qualified Modelica class name" },
        version: { type: "string", enum: ["2.0", "3.0"], default: "2.0", description: "FMI specification version" },
      },
      ui: {
        editorContextMenu: {
          group: "2_transform@2",
        },
        explorerContextMenu: {
          group: "modelscript_convert@1",
        },
        languageModelTool: {
          name: "modelscript_export_fmu",
          displayName: "Export Modelica Model to FMU",
          modelDescription: "Exports a Modelica model as a Functional Mock-up Unit (FMU 2.0 or 3.0).",
        },
      },
    },
    {
      id: "compile_wasm",
      title: "Compile to WebAssembly",
      description: "Compiles a Modelica model into a standalone WebAssembly module.",
      category: "transform",
      inputs: {
        name: { type: "string", description: "Fully qualified Modelica class name" },
      },
      ui: {
        editorContextMenu: {
          group: "2_transform@3",
        },
        explorerContextMenu: {
          group: "modelscript_convert@2",
        },
      },
    },
    {
      id: "analyze_blt",
      title: "Analyze BLT Structure",
      description: "Analyzes Block Lower Triangular (BLT) partitioning and algebraic loops for a Modelica model.",
      category: "query",
      inputs: {
        name: { type: "string", description: "Fully qualified Modelica class name" },
      },
      ui: {
        editorContextMenu: {
          group: "3_analysis@1",
        },
      },
    },
    {
      id: "query",
      title: "Query Model Structure",
      description: "Queries Modelica class structure, components, parameters, and extends hierarchy.",
      category: "query",
      inputs: {
        name: { type: "string", description: "Class or component name to query", required: true },
      },
      ui: {
        languageModelTool: {
          name: "modelscript_query",
          displayName: "Query Model Structure",
          modelDescription: "Queries semantic structure, components, parameters, and extends hierarchy.",
        },
      },
    },
    {
      id: "parse",
      title: "Parse Modelica Source Code",
      description: "Parses Modelica code and returns class declarations and syntax errors.",
      category: "query",
      inputs: {
        code: { type: "string", description: "Modelica source code", required: true },
      },
      ui: {
        languageModelTool: {
          name: "modelscript_parse",
          displayName: "Parse Modelica Source Code",
          modelDescription: "Parses Modelica code into CST/AST and returns syntax diagnostics.",
        },
      },
    },
  ],

  // ── Model Context Protocol (MCP) Server Configuration ───────────────────
  mcp: {
    serverName: "modelica-mcp",
    serverVersion: "1.0.0",
    tools: [
      {
        name: "modelica_load",
        description: "Load Modelica libraries from file system paths.",
        category: "ast",
        inputSchema: {
          paths: { type: "array", description: "File or directory paths", required: true, items: { type: "string" } },
        },
      },
      {
        name: "modelica_parse",
        description: "Parse inline Modelica source code and return a summary of classes and components.",
        category: "ast",
        inputSchema: {
          code: { type: "string", description: "Modelica source code", required: true },
        },
      },
      {
        name: "modelica_flatten",
        description: "Flatten a Modelica class to its DAE form.",
        category: "transformation",
        inputSchema: {
          name: { type: "string", description: "Fully qualified class name", required: true },
        },
      },
      {
        name: "modelica_simulate",
        description: "Flatten and simulate a Modelica model, returning time-series results.",
        category: "simulation",
        inputSchema: {
          name: { type: "string", description: "Fully qualified class name", required: true },
          startTime: { type: "number", description: "Simulation start time", default: 0 },
          stopTime: { type: "number", description: "Simulation stop time", default: 10 },
          interval: { type: "number", description: "Output interval" },
          solver: {
            type: "string",
            description: "ODE solver",
            enum: ["rk4", "dopri5", "bdf", "auto"],
            default: "dopri5",
          },
          format: { type: "string", description: "Output format", enum: ["json", "csv"], default: "json" },
        },
      },
      {
        name: "modelica_doe",
        description: "Run a Design of Experiments on a Modelica model across parameter ranges.",
        category: "simulation",
        inputSchema: {
          name: { type: "string", description: "Fully qualified class name", required: true },
          inputs: { type: "object", description: "Parameter ranges mapping", required: true },
          outputs: { type: "array", description: "Output variable names", required: true, items: { type: "string" } },
          strategy: {
            type: "string",
            enum: ["full-factorial", "latin-hypercube", "sobol", "central-composite"],
            default: "sobol",
          },
          numSamples: { type: "number", description: "Number of samples", default: 50 },
          stopTime: { type: "number", description: "Simulation stop time", default: 10 },
        },
      },
      {
        name: "modelica_sensitivity",
        description: "Run a One-At-a-Time sensitivity analysis on a Modelica model.",
        category: "simulation",
        inputSchema: {
          name: { type: "string", description: "Fully qualified class name", required: true },
          parameters: { type: "object", description: "Parameters to perturb", required: true },
          outputs: { type: "array", description: "Output variable names", required: true, items: { type: "string" } },
          stopTime: { type: "number", description: "Simulation stop time", default: 10 },
        },
      },
      {
        name: "modelica_query",
        description: "Introspect a Modelica class definition, components, extends hierarchy, and equations.",
        category: "query",
        inputSchema: {
          name: { type: "string", description: "Fully qualified class name", required: true },
        },
      },
    ],
    resources: [
      {
        uriTemplate: "modelica://workspace/{className}/ast",
        name: "Modelica AST Resource",
        mimeType: "application/json",
        description: "Abstract Syntax Tree of a loaded Modelica class",
      },
      {
        uriTemplate: "modelica://workspace/{className}/dae",
        name: "Modelica DAE Resource",
        mimeType: "text/plain",
        description: "Flattened DAE equations of a Modelica model",
      },
    ],
    prompts: [
      {
        name: "modelica_optimize_parameters",
        description: "Optimize parameters of a Modelica model to match target dynamics",
        arguments: [
          { name: "className", description: "Modelica class to optimize", required: true },
          { name: "objective", description: "Optimization objective metric", required: true },
        ],
        template: (args: Record<string, string>) =>
          `Optimize parameters for ${args["className"]} targeting objective: ${args["objective"]}`,
      },
    ],
  },

  // ── In-WASM AssemblyScript Kernel Sources ───────────────────────────────
  runtimeFiles:
    typeof import.meta !== "undefined" && import.meta.url
      ? [
          {
            filename: "flattener.ts",
            path: (() => {
              try {
                return new URL(
                  import.meta.url.includes("/dist/") ? "../../assembly/flattener.ts" : "../assembly/flattener.ts",
                  import.meta.url,
                ).pathname;
              } catch {
                return "flattener.ts";
              }
            })(),
          },
          {
            filename: "annotation.ts",
            path: (() => {
              try {
                return new URL(
                  import.meta.url.includes("/dist/") ? "../../assembly/annotation.ts" : "../assembly/annotation.ts",
                  import.meta.url,
                ).pathname;
              } catch {
                return "annotation.ts";
              }
            })(),
          },
        ]
      : [],

  // ── Lexical & GLR Parser Configuration ──────────────────────────────────
  word: ($) => $["identifier"]!,

  // Intentional GLR ambiguities resolved dynamically via LR state splitting
  conflicts: ($) => [
    [$["class_prefixes"]!],
    [$["component_reference"]!, $["identifier"]!],
    [$["external_function_call"]!, $["identifier"]!],
    [$["primary"]!, $["output_expression_list"]!],
    [$["equation_section"]!, $["primary"]!],
    [$["expression"]!],
    [$["some_equation"]!],
    [$["if_equation"]!],
    [$["if_statement"]!],
    [$["when_equation"]!],
    [$["when_statement"]!],
    [$["for_equation"]!],
    [$["for_statement"]!],
    [$["algorithm_section"]!, $["annotation_clause"]!],
    [$["equation_section"]!, $["annotation_clause"]!],
  ],

  // Grammar non-terminals inlined during CST construction to minimize tree depth
  inline: ["element_list", "component_list", "statement_or_procedure"],

  primitives: {
    nestedComment: { open: "/*", close: "*/" },
    lineComment: "//",
    multiWordKeywords: ["end if", "end for", "end while", "end when"],
  },

  // Reserved Modelica 3.x keywords (MLS §2.3.3) plus synchronous clock operators (MLS Chapter 16)
  reserved: {
    keyword: () =>
      [
        "algorithm",
        "and",
        "annotation",
        "backSample",
        "block",
        "break",
        "class",
        "Clock",
        "connect",
        "connector",
        "constant",
        "constrainedby",
        "der",
        "discrete",
        "each",
        "else",
        "elseif",
        "elsewhen",
        "encapsulated",
        "end",
        "enumeration",
        "equation",
        "expandable",
        "extends",
        "external",
        "false",
        "final",
        "flow",
        "for",
        "function",
        "hold",
        "if",
        "import",
        "impure",
        "in",
        "initial",
        "inner",
        "input",
        "interval",
        "loop",
        "model",
        "noClock",
        "not",
        "operator",
        "or",
        "outer",
        "output",
        "package",
        "parameter",
        "partial",
        "previous",
        "protected",
        "public",
        "pure",
        "record",
        "redeclare",
        "replaceable",
        "return",
        "sample",
        "shiftSample",
        "stream",
        "subSample",
        "superSample",
        "then",
        "true",
        "type",
        "when",
        "while",
        "within",
      ].map((kw) => token(kw)),
  },

  // ── Language Server Protocol (LSP) Integration ──────────────────────────
  lsp: {
    fileExtension: ".mo",
    icons: {
      light: "./assets/modelica/icon-light.png",
      dark: "./assets/modelica/icon-dark.png",
    },
    folding: [
      "class_definition",
      "equation_section",
      "algorithm_section",
      "if_equation",
      "if_statement",
      "for_equation",
      "for_statement",
      "while_statement",
      "when_equation",
      "when_statement",
      "external_clause",
      "class_modification",
      { rule: "import_clause", kind: "imports" },
      { rule: "annotation_clause", kind: "region", defaultCollapsed: true, collapsedText: "annotation(...)" },
    ],
    outline: ["component_declaration", "short_class_specifier", "long_class_specifier", "der_class_specifier"],
    handlers: {
      // Extracts 3D CAD / multibody visual shapes from a Modelica class
      "modelscript/getCadComponents": async (
        ctx: ModelicaLspRequestContext,
        params: { uri: string; className?: string },
      ) => {
        const sharedContext = ctx.parserService?.sharedContext;
        if (!sharedContext) return [];

        const unifiedIndex = ctx.workspaceManager?.unifiedWorkspace?.getIndex?.();
        if (!unifiedIndex) return [];

        let targetClassName: string | undefined = params.className;
        let targetSymbolId: number | undefined;

        for (const [id, entry] of unifiedIndex.symbols.entries()) {
          if (entry.resourceId === params.uri && (entry.kind === "Class" || entry.kind === "Def")) {
            if (params.className && (entry.name === params.className || entry.qualifiedName === params.className)) {
              targetSymbolId = id;
              targetClassName = entry.qualifiedName || entry.name;
              break;
            }
            if (!targetClassName && entry.parentId === null && entry.classPrefix !== "package") {
              targetSymbolId = id;
              targetClassName = entry.qualifiedName || entry.name;
            }
          }
        }

        // Fallback: if top-level is a package, pick the first non-package child model/class
        if (!targetClassName) {
          for (const [id, entry] of unifiedIndex.symbols.entries()) {
            if (
              entry.resourceId === params.uri &&
              (entry.kind === "Class" || entry.kind === "Def") &&
              entry.classPrefix !== "package"
            ) {
              targetSymbolId = id;
              targetClassName = entry.qualifiedName || entry.name;
              break;
            }
          }
        }

        if (!targetClassName) return [];
        const { createModelicaResourceResolver, extractModelicaCadComponents, uriToFsPath } =
          await import("./extensions/cad.js");
        const packageRoots = new Map<string, string>();
        for (const entry of unifiedIndex.symbols.values()) {
          if (entry.parentId === null && entry.resourceId && entry.name) {
            const fsPath = uriToFsPath(entry.resourceId);
            const idx = fsPath.lastIndexOf("/");
            if (idx > 0) {
              packageRoots.set(entry.name, fsPath.slice(0, idx));
            }
          }
        }
        const sharedFs =
          (ctx.workspaceManager as { fs?: unknown } | undefined)?.fs ??
          (sharedContext as { fs?: unknown } | undefined)?.fs ??
          (ctx.parserService as { sharedFs?: unknown } | undefined)?.sharedFs;
        const resolveResource = createModelicaResourceResolver({
          openDocuments: ctx.documents ?? ctx.documentManager?.documents,
          fs: sharedFs as Parameters<typeof createModelicaResourceResolver>[0]["fs"],
          documentUri: params.uri,
          packageRoots,
        });
        return extractModelicaCadComponents(sharedContext, targetClassName, targetSymbolId, params.uri, {
          resolveResource,
        });
      },
      // Compiles a Modelica shape/multibody assembly into ISO 10303 STEP format
      "modelscript/exportShapeToStep": async (
        ctx: ModelicaLspRequestContext,
        params: { uri: string; className: string },
      ) => {
        const classInstance = ctx.workspaceManager?.resolveModelicaClassInstance?.(params.uri, params.className);
        const modelicaEngine = ctx.workspaceManager?.getQueryEngine?.("modelica");
        if (!classInstance || !modelicaEngine) {
          throw new Error(`Could not resolve Modelica class ${params.className}`);
        }
        const queryDB = modelicaEngine.toQueryDB();
        const { ShapeFlattener } = await import("./extensions/shape-flattener.js");
        const { compileAssemblyToStep } = await import("@modelscript/cad");
        const flattener = new ShapeFlattener(queryDB);
        const assembly = flattener.flatten(classInstance.symbolId);
        const stepContent = compileAssemblyToStep(assembly);
        return { step: stepContent, name: assembly.name };
      },
      // Flattens a declarative ModelScript.Studies simulation study class
      "modelscript/flattenStudy": async (
        ctx: ModelicaLspRequestContext,
        params: { uri: string; className: string },
      ) => {
        const classInstance = ctx.workspaceManager?.resolveModelicaClassInstance?.(params.uri, params.className);
        const modelicaEngine = ctx.workspaceManager?.getQueryEngine?.("modelica");
        if (!classInstance || !modelicaEngine) {
          throw new Error(`Could not resolve Modelica class ${params.className}`);
        }
        const queryDB = modelicaEngine.toQueryDB();
        const { StudyFlattener } = await import("./extensions/study-flattener.js");
        const flattener = new StudyFlattener(queryDB);
        return flattener.flatten(classInstance.symbolId);
      },
    },
  },

  // ── Symbol Index Extraction Rules ───────────────────────────────────────
  symbols: {
    class_definition: { name: "name", kind: "Class", scope: true },
    component_declaration: { name: "declaration.name", kind: "Component", scope: false },
    extends_clause: { name: "type_specifier", kind: "Extends", scope: false },
    connect_equation: { name: "lhs", kind: "ConnectEquation", scope: false },
    import_clause: { name: "name", kind: "Import", scope: false },
  },

  // ── Compiler Lints & Analytical Domains ─────────────────────────────────
  lints: allModelicaLints,

  domains: {
    dae: domain.dae({
      indexReduction: "pantelides",
      tearing: "cellier",
      dualAD: true,
      warmStart: true,
      homotopy: true,
    }),
    simulation: domain.simulation({
      solver: "cvode",
      startTime: 0,
      stopTime: 10,
      stepSize: 0.001,
      tolerance: 1e-6,
    }),
    reasoner: domain.reasoner({
      expressivity: "OWL2RL",
      datalogFixpoint: "semi-naive",
    }),
    workspace: domain.workspace({
      incrementalQueries: true,
      memoization: "salsa",
    }),
    bounds: domain.octagon(),
  },

  // ── Schematic Diagram & Auto-Layout Rules ───────────────────────────────
  diagram: {
    entities: {
      component_declaration: {
        role: "node",
        label: "name",
        shape: "rect",
        spatial: {
          schema: "modelica",
          annotationField: "description",
          originField: "origin",
          extentField: "extent",
          rotationField: "rotation",
          invertY: true,
          autoLayout: "elk",
        },
        style: {
          stroke: "#2563eb",
          fill: "#eff6ff",
          strokeWidth: 2,
          rx: 4,
          ry: 4,
        },
      },
      class_definition: {
        role: "group",
        label: "name",
        shape: "package",
        style: {
          stroke: "#475569",
          fill: "#f8fafc",
          strokeWidth: 1,
        },
      },
    },
    connections: {
      connect_equation: {
        source: "from",
        target: "to",
        style: {
          stroke: "#2563eb",
          strokeWidth: 2,
          router: "manhattan",
          connector: "rounded",
        },
      },
    },
  },

  // ── Control-Flow Graph (CFG) Node Mapping ───────────────────────────────
  cfgNodes: {
    if_statement: {
      condition: "condition",
      trueBranch: "body",
      falseBranch: "finalBody",
    },
    while_statement: {
      condition: "condition",
      trueBranch: "body",
      isLoop: true,
    },
    for_statement: {
      trueBranch: "body",
      isLoop: true,
    },
    when_statement: {
      condition: "condition",
      trueBranch: "body",
      falseBranch: "elseBody",
    },
  },

  // ── Concrete Syntax Grammar Rules (MLS Appendix A) ──────────────────────
  rules: {
    program: ($) => $["stored_definition"]!,

    // A.2.1 Stored Definition – Within
    stored_definition: ($) =>
      seq(
        optional($["within_clause"]!),
        repeat(seq(optional(semanticToken("keyword", "final")), $["class_definition"]!, ";")),
      ),
    within_clause: ($) => seq(semanticToken("keyword", "within"), optional($["name"]!), ";"),

    // A.2.2 Class Definition
    class_definition: ($) =>
      seq(
        optional(semanticToken("keyword", "encapsulated")),
        field("class_prefixes", $["class_prefixes"]!),
        field("class_specifier", $["class_specifier"]!),
      ),

    class_prefixes: () =>
      seq(
        optional(semanticToken("keyword", "partial")),
        semanticToken(
          "keyword",
          choice(
            "class",
            "model",
            "block",
            "type",
            "package",
            seq(optional("expandable"), "connector"),
            seq(optional(choice("pure", "impure")), "function"),
            seq("operator", optional(choice("record", "function"))),
            "record",
          ),
        ),
      ),

    class_specifier: ($) => choice($["long_class_specifier"]!, $["short_class_specifier"]!, $["der_class_specifier"]!),

    long_class_specifier: ($) =>
      choice(
        seq(
          semanticToken("class", field("name", $["identifier"]!), ["declaration"]),
          field("description", optional($["description_string"]!)),
          field("composition", $["composition"]!),
          semanticToken("keyword", "end"),
          optional(semanticToken("class", field("end_name", $["identifier"]!))),
        ),
        seq(
          semanticToken("keyword", "extends"),
          semanticToken("class", field("name", $["identifier"]!), ["declaration"]),
          optional($["class_modification"]!),
          field("description", optional($["description_string"]!)),
          field("composition", $["composition"]!),
          semanticToken("keyword", "end"),
          optional(semanticToken("class", field("end_name", $["identifier"]!))),
        ),
      ),

    short_class_specifier: ($) =>
      choice(
        seq(
          semanticToken("class", field("name", $["identifier"]!), ["declaration"]),
          semanticToken("operator", "="),
          field("base_prefix", $["base_prefix"]!),
          field("type_specifier", $["type_specifier"]!),
          optional(field("array_subscripts", $["array_subscripts"]!)),
          field("class_modification", optional($["class_modification"]!)),
          field("description", $["description"]!),
        ),
        seq(
          semanticToken("class", field("name", $["identifier"]!), ["declaration"]),
          semanticToken("operator", "="),
          semanticToken("keyword", "enumeration"),
          "(",
          choice(optional(field("enum_list", $["enum_list"]!)), semanticToken("operator", ":")),
          ")",
          field("description", $["description"]!),
        ),
        seq(
          semanticToken("class", field("name", $["identifier"]!), ["declaration"]),
          semanticToken("operator", "="),
          semanticToken("keyword", "$overload"),
          "(",
          $["type_specifier"]!,
          repeat(seq(",", $["type_specifier"]!)),
          ")",
          field("description", $["description"]!),
        ),
      ),

    der_class_specifier: ($) =>
      seq(
        semanticToken("class", field("name", $["identifier"]!), ["declaration"]),
        semanticToken("operator", "="),
        semanticToken("keyword", "der"),
        "(",
        $["type_specifier"]!,
        ",",
        $["identifier"]!,
        repeat(seq(",", $["identifier"]!)),
        ")",
        $["description"]!,
      ),

    base_prefix: ($) => optional($["type_prefix"]!),

    enum_list: ($) => seq($["enumeration_literal"]!, repeat(seq(",", $["enumeration_literal"]!))),

    enumeration_literal: ($) => seq(semanticToken("enumMember", $["identifier"]!, ["declaration"]), $["description"]!),

    composition: ($) =>
      seq(
        $["element_list"]!,
        repeat(
          choice(
            seq(semanticToken("keyword", "public"), $["element_list"]!),
            seq(semanticToken("keyword", "protected"), $["element_list"]!),
            $["equation_section"]!,
            $["algorithm_section"]!,
          ),
        ),
        optional(
          seq($["external_clause"]!, ";", optional(seq(field("annotation_clause", $["annotation_clause"]!), ";"))),
        ),
      ),

    external_clause: ($) =>
      seq(
        semanticToken("keyword", "external"),
        optional($["language_specification"]!),
        optional($["external_function_call"]!),
        optional($["annotation_clause"]!),
      ),

    language_specification: ($) => $["string_literal"]!,

    external_function_call: ($) =>
      choice(
        seq(
          $["component_reference"]!,
          semanticToken("operator", "="),
          semanticToken("function", $["identifier"]!),
          "(",
          optional($["expression_list"]!),
          ")",
        ),
        seq(semanticToken("function", $["identifier"]!), "(", optional($["expression_list"]!), ")"),
      ),

    element_list: ($) =>
      repeat(choice(seq($["element"]!, ";"), seq(field("annotation_clause", $["annotation_clause"]!), ";"))),

    element: ($) =>
      choice(
        field("import_clause", $["import_clause"]!),
        field("extends_clause", $["extends_clause"]!),
        seq(
          optional(semanticToken("keyword", "redeclare")),
          optional(semanticToken("keyword", "final")),
          optional(semanticToken("keyword", "inner")),
          optional(semanticToken("keyword", "outer")),
          choice(
            field("class_definition", $["class_definition"]!),
            field("component_clause", $["component_clause"]!),
            seq(
              semanticToken("keyword", "replaceable"),
              choice(
                field("class_definition", $["class_definition"]!),
                field("component_clause", $["component_clause"]!),
              ),
              optional(
                seq(field("constraining_clause", $["constraining_clause"]!), field("description", $["description"]!)),
              ),
            ),
          ),
        ),
      ),

    import_clause: ($) =>
      seq(
        semanticToken("keyword", "import"),
        choice(
          seq(
            semanticToken("namespace", field("alias", $["identifier"]!), ["declaration"]),
            semanticToken("operator", "="),
            semanticToken("namespace", field("name", $["name"]!)),
          ),
          seq(
            semanticToken("namespace", field("name", $["name"]!)),
            optional(choice(".*", seq(".", choice("*", seq("{", field("import_list", $["import_list"]!), "}"))))),
          ),
        ),
        field("description", $["description"]!),
      ),

    import_list: ($) => seq($["identifier"]!, repeat(seq(",", $["identifier"]!))),

    // A.2.3 Extends
    extends_clause: ($) =>
      seq(
        semanticToken("keyword", "extends"),
        field("type_specifier", $["type_specifier"]!),
        optional($["class_or_inheritance_modification"]!),
        optional($["annotation_clause"]!),
      ),

    constraining_clause: ($) =>
      seq(
        semanticToken("keyword", choice("constrainedby", "extends")),
        field("type_specifier", $["type_specifier"]!),
        optional(field("modification", $["class_modification"]!)),
      ),

    class_or_inheritance_modification: ($) => seq("(", optional($["argument_or_inheritance_modification_list"]!), ")"),

    argument_or_inheritance_modification_list: ($) =>
      seq(
        choice($["argument"]!, $["inheritance_modification"]!),
        repeat(seq(",", choice($["argument"]!, $["inheritance_modification"]!))),
      ),

    inheritance_modification: ($) =>
      seq(semanticToken("keyword", "break"), choice($["connect_equation"]!, $["identifier"]!)),

    // A.2.4 Component Clause
    component_clause: ($) =>
      choice(
        seq(
          field("type_prefix", $["type_prefix"]!),
          field("type_specifier", $["type_specifier"]!),
          optional(field("array_subscripts", $["array_subscripts"]!)),
          field("component_list", $["component_list"]!),
        ),
        seq(
          field("type_specifier", $["type_specifier"]!),
          optional(field("array_subscripts", $["array_subscripts"]!)),
          field("component_list", $["component_list"]!),
        ),
      ),

    type_prefix: () =>
      choice(
        seq(
          semanticToken("keyword", choice("flow", "stream")),
          optional(semanticToken("keyword", choice("discrete", "parameter", "constant"))),
          optional(semanticToken("keyword", choice("input", "output"))),
        ),
        seq(
          semanticToken("keyword", choice("discrete", "parameter", "constant")),
          optional(semanticToken("keyword", choice("input", "output"))),
        ),
        semanticToken("keyword", choice("input", "output")),
      ),

    component_list: ($) =>
      seq(
        field("component_declaration", $["component_declaration"]!),
        repeat(seq(",", field("component_declaration", $["component_declaration"]!))),
      ),

    component_declaration: ($) =>
      seq(
        field("declaration", $["declaration"]!),
        optional($["condition_attribute"]!),
        field("description", $["description"]!),
      ),

    condition_attribute: ($) => seq(semanticToken("keyword", "if"), $["expression"]!),

    declaration: ($) =>
      seq(
        semanticToken("property", field("name", $["identifier"]!), ["declaration"]),
        optional(field("array_subscripts", $["array_subscripts"]!)),
        optional(field("modification", $["modification"]!)),
      ),

    // A.2.5 Modification
    modification: ($) =>
      choice(
        seq(
          field("class_modification", $["class_modification"]!),
          optional(
            seq(semanticToken("operator", "="), field("modification_expression", $["modification_expression"]!)),
          ),
        ),
        seq(semanticToken("operator", "="), field("modification_expression", $["modification_expression"]!)),
      ),

    modification_expression: ($) => choice($["expression"]!, semanticToken("keyword", "break")),

    class_modification: ($) => seq("(", optional($["argument_list"]!), ")"),

    argument_list: ($) => seq($["argument"]!, repeat(seq(",", $["argument"]!))),

    argument: ($) => choice($["element_modification_or_replaceable"]!, $["element_redeclaration"]!),

    element_modification_or_replaceable: ($) =>
      seq(
        optional(semanticToken("keyword", field("is_each", "each"))),
        optional(semanticToken("keyword", field("is_final", "final"))),
        choice(field("modification", $["element_modification"]!), field("replaceable", $["element_replaceable"]!)),
      ),

    element_modification: ($) =>
      seq(
        field("name", $["name"]!),
        optional(field("modification", $["modification"]!)),
        optional($["description_string"]!),
      ),

    element_redeclaration: ($) =>
      seq(
        semanticToken("keyword", "redeclare"),
        optional(semanticToken("keyword", field("is_each", "each"))),
        optional(semanticToken("keyword", field("is_final", "final"))),
        choice(
          field("class_definition", $["class_definition"]!),
          field("component_clause1", $["component_clause1"]!),
          field("element_replaceable", $["element_replaceable"]!),
        ),
      ),

    element_replaceable: ($) =>
      seq(
        semanticToken("keyword", "replaceable"),
        choice(field("class_definition", $["class_definition"]!), field("component_clause1", $["component_clause1"]!)),
        optional(field("constraining_clause", $["constraining_clause"]!)),
      ),

    component_clause1: ($) =>
      choice(
        seq(
          field("type_prefix", $["type_prefix"]!),
          field("type_specifier", $["type_specifier"]!),
          field("declaration", $["component_declaration1"]!),
        ),
        seq(field("type_specifier", $["type_specifier"]!), field("declaration", $["component_declaration1"]!)),
      ),

    component_declaration1: ($) =>
      seq(field("declaration", $["declaration"]!), field("description", $["description"]!)),

    short_class_definition: ($) => seq($["class_prefixes"]!, $["short_class_specifier"]!),

    // A.2.6 Equations
    equation_section: ($) =>
      seq(
        optional(semanticToken("keyword", "initial")),
        semanticToken("keyword", "equation"),
        repeat(choice(seq($["some_equation"]!, ";"), seq($["annotation_clause"]!, ";"))),
      ),

    algorithm_section: ($) =>
      seq(
        optional(semanticToken("keyword", "initial")),
        semanticToken("keyword", "algorithm"),
        repeat(choice(seq($["statement"]!, ";"), seq($["annotation_clause"]!, ";"))),
      ),

    some_equation: ($) =>
      seq(
        choice(
          $["equation_or_procedure"]!,
          $["if_equation"]!,
          $["for_equation"]!,
          $["connect_equation"]!,
          $["when_equation"]!,
        ),
        $["description"]!,
      ),

    // GLR parsers handle this without needing left-factoring!
    equation_or_procedure: ($) => choice($["simple_equation"]!, $["function_call"]!),

    simple_equation: ($) =>
      seq(field("lhs", $["lhs_expression"]!), semanticToken("operator", "="), field("rhs", $["expression"]!)),

    statement: ($) =>
      seq(
        choice(
          $["statement_or_procedure"]!,
          seq("(", $["output_expression_list"]!, ")", semanticToken("operator", ":="), $["function_call"]!),
          semanticToken("keyword", "break"),
          semanticToken("keyword", "return"),
          $["if_statement"]!,
          $["for_statement"]!,
          $["while_statement"]!,
          $["when_statement"]!,
        ),
        $["description"]!,
      ),

    statement_or_procedure: ($) => choice($["function_call"]!, $["assignment_statement"]!),

    assignment_statement: ($) =>
      choice(
        seq(
          field("target", $["component_reference"]!),
          semanticToken("operator", ":="),
          field("value", $["expression"]!),
        ),
        seq(
          semanticToken("keyword", "der"),
          "(",
          field("target", $["component_reference"]!),
          ")",
          semanticToken("operator", ":="),
          field("value", $["expression"]!),
        ),
      ),

    function_call: ($) =>
      seq(field("name", semanticToken("function", $["component_reference"]!)), field("args", $["function_call_args"]!)),

    if_equation: ($) =>
      seq(
        semanticToken("keyword", "if"),
        field("condition", $["expression"]!),
        semanticToken("keyword", "then"),
        field("body", repeat(seq($["some_equation"]!, ";"))),
        repeat(
          seq(
            semanticToken("keyword", "elseif"),
            field("elseCondition", $["expression"]!),
            semanticToken("keyword", "then"),
            field("elseBody", repeat(seq($["some_equation"]!, ";"))),
          ),
        ),
        optional(seq(semanticToken("keyword", "else"), field("finalBody", repeat(seq($["some_equation"]!, ";"))))),
        semanticToken("keyword", "end if"),
      ),

    if_statement: ($) =>
      seq(
        semanticToken("keyword", "if"),
        field("condition", $["expression"]!),
        semanticToken("keyword", "then"),
        field("body", repeat(seq($["statement"]!, ";"))),
        repeat(
          seq(
            semanticToken("keyword", "elseif"),
            field("elseCondition", $["expression"]!),
            semanticToken("keyword", "then"),
            field("elseBody", repeat(seq($["statement"]!, ";"))),
          ),
        ),
        optional(seq(semanticToken("keyword", "else"), field("finalBody", repeat(seq($["statement"]!, ";"))))),
        semanticToken("keyword", "end if"),
      ),

    for_equation: ($) =>
      seq(
        semanticToken("keyword", "for"),
        field("indices", $["for_indices"]!),
        semanticToken("keyword", "loop"),
        field("body", repeat(seq($["some_equation"]!, ";"))),
        semanticToken("keyword", "end for"),
      ),

    for_statement: ($) =>
      seq(
        semanticToken("keyword", "for"),
        field("indices", $["for_indices"]!),
        semanticToken("keyword", "loop"),
        field("body", repeat(seq($["statement"]!, ";"))),
        semanticToken("keyword", "end for"),
      ),

    for_indices: ($) => seq($["for_index"]!, repeat(seq(",", $["for_index"]!))),

    for_index: ($) =>
      seq(
        semanticToken("variable", field("variable", $["identifier"]!), ["declaration"]),
        optional(seq(semanticToken("keyword", "in"), field("range", $["expression"]!))),
      ),

    while_statement: ($) =>
      seq(
        semanticToken("keyword", "while"),
        field("condition", $["expression"]!),
        semanticToken("keyword", "loop"),
        field("body", repeat(seq($["statement"]!, ";"))),
        semanticToken("keyword", "end while"),
      ),

    when_equation: ($) =>
      seq(
        semanticToken("keyword", "when"),
        field("condition", $["expression"]!),
        semanticToken("keyword", "then"),
        field("body", repeat(seq($["some_equation"]!, ";"))),
        repeat(
          seq(
            semanticToken("keyword", "elsewhen"),
            field("elseCondition", $["expression"]!),
            semanticToken("keyword", "then"),
            field("elseBody", repeat(seq($["some_equation"]!, ";"))),
          ),
        ),
        semanticToken("keyword", "end when"),
      ),

    when_statement: ($) =>
      seq(
        semanticToken("keyword", "when"),
        field("condition", $["expression"]!),
        semanticToken("keyword", "then"),
        field("body", repeat(seq($["statement"]!, ";"))),
        repeat(
          seq(
            semanticToken("keyword", "elsewhen"),
            field("elseCondition", $["expression"]!),
            semanticToken("keyword", "then"),
            field("elseBody", repeat(seq($["statement"]!, ";"))),
          ),
        ),
        semanticToken("keyword", "end when"),
      ),

    connect_equation: ($) =>
      seq(
        semanticToken("keyword", "connect"),
        "(",
        field("lhs", $["component_reference"]!),
        ",",
        field("rhs", $["component_reference"]!),
        ")",
      ),

    // A.2.7 Expressions (Flattened for AST efficiency)
    expression: ($) =>
      choice(
        $["primary"]!,

        // if expression
        prec(
          PRECEDENCE.if_exp,
          seq(
            semanticToken("keyword", "if"),
            $["expression"]!,
            semanticToken("keyword", "then"),
            $["expression"]!,
            repeat(
              seq(
                semanticToken("keyword", "elseif"),
                $["expression"]!,
                semanticToken("keyword", "then"),
                $["expression"]!,
              ),
            ),
            semanticToken("keyword", "else"),
            $["expression"]!,
          ),
        ),

        // range (:)
        prec.left(
          PRECEDENCE.range,
          seq(field("left", $["expression"]!), semanticToken("operator", ":"), field("right", $["expression"]!)),
        ),

        // logical or
        prec.left(
          PRECEDENCE.or,
          seq(field("left", $["expression"]!), semanticToken("keyword", "or"), field("right", $["expression"]!)),
        ),

        // logical and
        prec.left(
          PRECEDENCE.and,
          seq(field("left", $["expression"]!), semanticToken("keyword", "and"), field("right", $["expression"]!)),
        ),

        // logical not
        prec(PRECEDENCE.not, seq(semanticToken("keyword", "not"), field("operand", $["expression"]!))),

        // relation
        prec.left(
          PRECEDENCE.relational,
          seq(
            field("left", $["expression"]!),
            semanticToken("operator", choice("<", "<=", ">", ">=", "==", "<>")),
            field("right", $["expression"]!),
          ),
        ),

        // add/sub
        prec.left(
          PRECEDENCE.add,
          seq(
            field("left", $["expression"]!),
            semanticToken("operator", choice("+", "-", ".+", ".-")),
            field("right", $["expression"]!),
          ),
        ),

        // unary add/sub
        prec(
          PRECEDENCE.unary,
          seq(semanticToken("operator", choice("+", "-", ".+", ".-")), field("operand", $["expression"]!)),
        ),

        // mul/div
        prec.left(
          PRECEDENCE.mul,
          seq(
            field("left", $["expression"]!),
            semanticToken("operator", choice("*", "/", ".*", "./")),
            field("right", $["expression"]!),
          ),
        ),

        // exp
        prec.right(
          PRECEDENCE.exp,
          seq(
            field("left", $["expression"]!),
            semanticToken("operator", choice("^", ".^")),
            field("right", $["expression"]!),
          ),
        ),

        // postfix transpose (')
        prec(PRECEDENCE.postfix_transpose, seq(field("operand", $["primary"]!), semanticToken("operator", "'"))),
      ),

    primary: ($) =>
      choice(
        $["unsigned_number"]!,
        $["string_literal"]!,
        semanticToken("keyword", "false"),
        semanticToken("keyword", "true"),
        semanticToken("keyword", "time"),
        seq(semanticToken("keyword", "time"), $["array_subscripts"]!),
        semanticToken("keyword", "end"),
        seq(field("callee", $["component_reference"]!), field("args", $["function_call_args"]!)),
        seq(semanticToken("keyword", "der"), "(", field("argument", $["expression_list"]!), ")"),
        seq(semanticToken("keyword", "initial"), "(", ")"),
        seq(semanticToken("keyword", "pure"), "(", optional(field("args", $["function_arguments"]!)), ")"),
        $["component_reference"]!,
        seq(
          "(",
          choice(field("expression", $["expression"]!), field("expression", $["output_expression_list"]!)),
          ")",
          optional(choice(field("subscripts", $["array_subscripts"]!), seq(".", field("member", $["identifier"]!)))),
        ),
        seq("[", field("rows", seq($["expression_list"]!, repeat(seq(";", $["expression_list"]!)))), "]"),
        seq("{", field("arguments", $["array_arguments"]!), "}"),
      ),

    lhs_expression: ($) =>
      choice(
        $["lhs_primary"]!,

        // range (:)
        prec.left(
          PRECEDENCE.range,
          seq(field("left", $["lhs_expression"]!), semanticToken("operator", ":"), field("right", $["expression"]!)),
        ),

        // logical or
        prec.left(
          PRECEDENCE.or,
          seq(field("left", $["lhs_expression"]!), semanticToken("keyword", "or"), field("right", $["expression"]!)),
        ),

        // logical and
        prec.left(
          PRECEDENCE.and,
          seq(field("left", $["lhs_expression"]!), semanticToken("keyword", "and"), field("right", $["expression"]!)),
        ),

        // logical not
        prec(PRECEDENCE.not, seq(semanticToken("keyword", "not"), field("operand", $["expression"]!))),

        // relation
        prec.left(
          PRECEDENCE.relational,
          seq(
            field("left", $["lhs_expression"]!),
            semanticToken("operator", choice("<", "<=", ">", ">=", "==", "<>")),
            field("right", $["expression"]!),
          ),
        ),

        // add/sub
        prec.left(
          PRECEDENCE.add,
          seq(
            field("left", $["lhs_expression"]!),
            semanticToken("operator", choice("+", "-", ".+", ".-")),
            field("right", $["expression"]!),
          ),
        ),

        // unary add/sub
        prec(
          PRECEDENCE.unary,
          seq(semanticToken("operator", choice("+", "-", ".+", ".-")), field("operand", $["expression"]!)),
        ),

        // mul/div
        prec.left(
          PRECEDENCE.mul,
          seq(
            field("left", $["lhs_expression"]!),
            semanticToken("operator", choice("*", "/", ".*", "./")),
            field("right", $["expression"]!),
          ),
        ),

        // exp
        prec.right(
          PRECEDENCE.exp,
          seq(
            field("left", $["lhs_expression"]!),
            semanticToken("operator", choice("^", ".^")),
            field("right", $["expression"]!),
          ),
        ),

        // postfix transpose (')
        prec(PRECEDENCE.postfix_transpose, seq(field("operand", $["lhs_primary"]!), semanticToken("operator", "'"))),
      ),

    lhs_primary: ($) =>
      choice(
        $["unsigned_number"]!,
        $["string_literal"]!,
        semanticToken("keyword", "false"),
        semanticToken("keyword", "true"),
        semanticToken("keyword", "time"),
        seq(semanticToken("keyword", "time"), $["array_subscripts"]!),
        seq(field("callee", $["component_reference"]!), field("args", $["function_call_args"]!)),
        seq(semanticToken("keyword", "der"), "(", field("argument", $["expression_list"]!), ")"),
        seq(semanticToken("keyword", "pure"), "(", optional(field("args", $["function_arguments"]!)), ")"),
        $["component_reference"]!,
        seq(
          "(",
          choice(field("expression", $["expression"]!), field("expression", $["output_expression_list"]!)),
          ")",
          optional(choice(field("subscripts", $["array_subscripts"]!), seq(".", field("member", $["identifier"]!)))),
        ),
        seq("[", field("rows", seq($["expression_list"]!, repeat(seq(";", $["expression_list"]!)))), "]"),
        seq("{", field("arguments", $["array_arguments"]!), "}"),
      ),

    unsigned_number: ($) => choice($["unsigned_integer"]!, $["unsigned_real"]!),

    type_specifier: ($) => choice(seq(".", semanticToken("type", $["name"]!)), semanticToken("type", $["name"]!)),

    name: ($) => choice($["identifier"]!, prec.left(1, seq($["name"]!, ".", $["identifier"]!))),

    component_reference: ($) =>
      choice(
        seq(
          semanticToken("property", $["identifier"]!),
          optional($["array_subscripts"]!),
          repeat(seq(".", semanticToken("property", $["identifier"]!), optional($["array_subscripts"]!))),
        ),
        seq(
          ".",
          semanticToken("property", $["identifier"]!),
          optional($["array_subscripts"]!),
          repeat(seq(".", semanticToken("property", $["identifier"]!), optional($["array_subscripts"]!))),
        ),
      ),

    result_reference: ($) =>
      choice(
        $["component_reference"]!,
        semanticToken("keyword", "time"),
        seq(
          semanticToken("keyword", "der"),
          "(",
          choice($["component_reference"]!, semanticToken("keyword", "time")),
          optional(seq(",", $["unsigned_integer"]!)),
          ")",
        ),
      ),

    function_call_args: ($) => choice(seq("(", ")"), seq("(", $["function_arguments"]!, ")")),

    function_arguments: ($) =>
      choice(
        seq($["function_argument"]!, optional(seq(",", $["function_arguments_non_first"]!))),
        seq($["expression"]!, semanticToken("keyword", "for"), $["for_indices"]!),
        $["named_arguments"]!,
      ),

    function_arguments_non_first: ($) =>
      choice(
        seq($["function_argument"]!, optional(seq(",", $["function_arguments_non_first"]!))),
        $["named_arguments"]!,
      ),

    array_arguments: ($) =>
      seq(
        $["expression"]!,
        optional(
          choice(seq(",", $["array_arguments_non_first"]!), seq(semanticToken("keyword", "for"), $["for_indices"]!)),
        ),
      ),

    array_arguments_non_first: ($) => seq($["expression"]!, optional(seq(",", $["array_arguments_non_first"]!))),

    named_arguments: ($) => seq($["named_argument"]!, optional(seq(",", $["named_arguments"]!))),

    named_argument: ($) =>
      seq(
        semanticToken("property", field("name", $["identifier"]!)),
        semanticToken("operator", "="),
        field("value", $["function_argument"]!),
      ),

    function_argument: ($) => choice($["function_partial_application"]!, $["expression"]!),

    function_partial_application: ($) =>
      seq(semanticToken("keyword", "function"), $["type_specifier"]!, "(", optional($["named_arguments"]!), ")"),

    output_expression_list: ($) =>
      choice(
        seq(),
        seq(optional($["expression"]!), ",", optional($["expression"]!), repeat(seq(",", optional($["expression"]!)))),
      ),

    expression_list: ($) => seq($["expression"]!, repeat(seq(",", $["expression"]!))),

    array_subscripts: ($) => seq("[", $["subscript"]!, repeat(seq(",", $["subscript"]!)), "]"),

    subscript: ($) => choice(semanticToken("operator", field("flexible", ":")), field("expression", $["expression"]!)),

    description: ($) => seq(optional($["description_string"]!), optional($["annotation_clause"]!)),

    description_string: ($) =>
      seq($["string_literal"]!, repeat(seq(semanticToken("operator", "+"), $["string_literal"]!))),

    annotation_clause: ($) => seq(semanticToken("keyword", "annotation"), $["class_modification"]!),

    // Tokens
    identifier: () => semanticToken("variable", token(/[a-zA-Z_][a-zA-Z0-9_]*|'([^'\\\r\n]|\\.)*'/)),
    string_literal: () => semanticToken("string", token(/"(?:[^"\\]|\\.)*"/)),
    unsigned_integer: () => semanticToken("number", token(/\d+/)),
    unsigned_real: () =>
      semanticToken("number", token(/\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+/)),
  },

  /**
   * Reusable CST/scope queries exposed on `db` for lint and language service rules.
   */
  queries: {
    /** Resolves the primitive type mask of a component identifier declared or inherited in `classNode`. */
    resolveComponentTypeInClass: (db: CodeGraph, classNode: u32, identNode: u32, $: Record<string, u16>): u16 => {
      return getVariableTypeInClass(db, classNode, identNode, $);
    },

    /** Resolves the primitive type mask of a dotted component reference starting from `enclosingClass`. */
    resolveDottedType: (db: CodeGraph, enclosingClass: u32, compRefNode: u32, $: Record<string, u16>): u16 => {
      return getDottedVariableType(db, enclosingClass, compRefNode, $);
    },

    /** Walks up the CST ancestor chain from `node` to find the nearest enclosing `class_definition` node. */
    resolveEnclosingClass: (db: CodeGraph, node: u32, $: { class_definition: u16 }): u32 => {
      for (const anc of db.ast.getAncestors(node, 0)) {
        if (db.ast.getType(anc) == $.class_definition) {
          return anc;
        }
      }
      return 0;
    },
  },

  /** Whitespace tokens skipped automatically between grammar productions. */
  extras: () => [/\s+/],

  /**
   * Polyglot Triple Graph Grammar (TGG) synchronization rules mapping Modelica constructs
   * to and from SysML v2 (`sysml2`), OWL2 (`owl2`), and CSV (`csv`).
   */
  polyglot: modelicaPolyglotConfig,
});

export default modelicaLanguage;
