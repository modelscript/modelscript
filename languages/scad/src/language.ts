// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Solid } from "@modelscript/cad";
import { choice, def, field, language, optional, prec, ref, repeat, semanticToken, seq } from "@modelscript/dsl";
import { indexScadDocument } from "./indexing.js";
import type { ScadCstNode } from "./patcher.js";
import { scadPolyglotConfig } from "./tgg/index.js";
import { scadWriteback } from "./writeback.js";

interface ScadLspActionContext {
  languageId?: string | undefined;
  uri?: string | undefined;
  documentText?: string | undefined;
  documents?: { get(uri: string): { getText(): string } | undefined } | undefined;
  documentManager?:
    | {
        documents?:
          | {
              get(uri: string): { getText(): string } | undefined;
              all?(): { uri: string; getText(): string }[];
            }
          | undefined;
        documentTrees?:
          | Map<string, { text?: string | undefined; tree?: { rootNode?: ScadCstNode | undefined } | undefined }>
          | undefined;
      }
    | undefined;
  workspaceManager?: unknown;
  sharedFs?: { read(uri: string): Promise<string> | string } | undefined;
  compileStepFromSources?: unknown;
  parserService?:
    | {
        ensureLanguageParserLoaded?(lang: string): Promise<unknown>;
        getParser(
          lang: string,
        ): Promise<{ parse(source: string): { rootNode?: ScadCstNode | undefined } | null } | null>;
      }
    | undefined;
}

async function resolveScadSourceAndRoot(
  ctx: ScadLspActionContext,
  params?: { uri?: string | undefined; documentText?: string | undefined },
): Promise<{ uri: string | undefined; source: string | undefined; rootNode: ScadCstNode | undefined }> {
  const uri = params?.uri ?? ctx.uri;
  let source = params?.documentText ?? ctx.documentText;

  if (!source && uri && ctx.documents) {
    source = ctx.documents.get(uri)?.getText();
  }
  if (!source && uri && ctx.documentManager?.documents) {
    source = ctx.documentManager.documents.get(uri)?.getText();
    if (!source && typeof ctx.documentManager.documents.all === "function") {
      const targetName = uri.split("/").pop();
      for (const doc of ctx.documentManager.documents.all()) {
        if (doc.uri === uri || (targetName && doc.uri.endsWith(`/${targetName}`))) {
          source = doc.getText();
          if (source) break;
        }
      }
    }
  }
  if (!source && uri && ctx.documentManager?.documentTrees) {
    source = ctx.documentManager.documentTrees.get(uri)?.text;
    if (!source) {
      const targetName = uri.split("/").pop();
      for (const [k, entry] of ctx.documentManager.documentTrees) {
        if (k === uri || (targetName && k.endsWith(`/${targetName}`))) {
          source = entry.text;
          if (source) break;
        }
      }
    }
  }
  if (!source && uri && ctx.sharedFs) {
    try {
      source = await ctx.sharedFs.read(uri);
    } catch {}
  }

  const cachedTree = uri ? ctx.documentManager?.documentTrees?.get(uri) : undefined;
  let rootNode: ScadCstNode | undefined =
    cachedTree && (!source || cachedTree.text === source) ? cachedTree.tree?.rootNode : undefined;
  if (!rootNode && source && ctx.parserService) {
    try {
      await ctx.parserService.ensureLanguageParserLoaded?.("scad");
      const parser = await ctx.parserService.getParser("scad");
      if (parser) {
        const tree = parser.parse(source);
        rootNode = tree?.rootNode;
      }
    } catch {}
  }
  if (!rootNode && source) {
    try {
      const { getScadParser } = await import("./index.js");
      const parser = await getScadParser();
      const tree = parser.parse(source);
      rootNode = tree?.rootNode;
    } catch {}
  }

  return { uri, source, rootNode };
}

interface ScadLintSymbol {
  id: number | string;
  kind?: string | undefined;
  name?: string | undefined;
  parentId: number | string | null;
  resourceId?: string | number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  fieldRanges?: Record<string, { startOffset: number; endOffset: number }> | undefined;
}

interface ScadLintDb {
  childrenOf(parentId: number | string): ScadLintSymbol[];
  byName(name: string): ScadLintSymbol[];
}

/**
 * Operator precedence levels for OpenSCAD expressions (from lowest to highest binding strength).
 */
const PREC = {
  CONDITIONAL: 1,
  OR: 2,
  AND: 3,
  EQUALITY: 4,
  RELATIONAL: 5,
  ADDITIVE: 6,
  MULTIPLICATIVE: 7,
  POWER: 8,
  UNARY: 9,
  POSTFIX: 10,
  PRIMARY: 11,
} as const;

/**
 * OpenSCAD (`.scad`) language definition for ModelScript.
 *
 * Defines the GLR grammar (supporting both traditional OpenSCAD prefix transforms and
 * fluent method-chaining syntax), LSP custom request handlers, 3D CSG preview/STEP export actions,
 * bidirectional writeback, and polyglot TGG rules linking SCAD geometry to SysML v2, STEP, and Modelica.
 */
export const scadLanguage = language({
  name: "scad",
  fileExtensions: [".scad"],
  maturity: "beta",
  lsp: {
    fileExtensions: [".scad"],
    icons: {
      light: "./assets/scad/icon-light.png",
      dark: "./assets/scad/icon-dark.png",
    },
    handlers: {
      // Custom LSP request to extract parametric CAD components and source ranges for the 3D viewport
      "modelscript/getCadComponents": async (
        ctx: import("@modelscript/dsl").LanguageRequestContext,
        params: { uri: string; documentText?: string | undefined },
      ) => {
        const { uri, source, rootNode } = await resolveScadSourceAndRoot(ctx as ScadLspActionContext, params);
        if (!source) return [];

        const { extractScadCadComponents } = await import("./index.js");
        return extractScadCadComponents(source, rootNode, uri);
      },
    },
  },
  ui: {
    panels: [
      {
        id: "scadEditor",
        viewType: "modelscript.scadEditor",
        title: "OpenSCAD Parametric CSG Inspector",
        shortTitle: "OpenSCAD",
        selector: ["*.scad"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/ScadPanel.tsx",
        artifactViewTypes: ["scad", "openscad"],
      },
    ],
    toolbarButtons: [
      {
        id: "previewCsg",
        label: "Compile 3D CSG Geometry",
        shortLabel: "Compile 3D",
        tooltip: "Evaluate OpenSCAD CSG tree and refresh 3D mesh",
        icon: "stack",
        views: ["3d", "code"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 10,
        actionId: "preview_csg",
      },
      {
        id: "exportStep",
        label: "Export ISO 10303 STEP",
        shortLabel: "Export STEP",
        tooltip: "Export evaluated solid geometry as an ISO 10303 STEP AP242 file",
        icon: "download",
        views: ["3d"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 20,
        actionId: "export_step",
      },
    ],
  },

  // Bidirectional writeback handler for updating SCAD source dimensions and transforms from 3D gizmos
  writeback: scadWriteback,

  indexing: {
    indexFile: indexScadDocument,
  },

  diagram: {
    placement: {
      persistence: "sidecar",
    },
    mutations: {
      createNode: (className: string, _name: string, x: number, y: number) => {
        const px = Math.round(x);
        const py = Math.round(y);
        const low = className.toLowerCase();
        if (low === "cylinder") return `translate([${px}, ${py}, 0]) cylinder(h = 20, r = 10, center = true);\n`;
        if (low === "sphere") return `translate([${px}, ${py}, 0]) sphere(r = 10);\n`;
        if (low === "difference" || low === "union" || low === "intersection") {
          return `${low}() {\n  translate([${px}, ${py}, 0]) cube([20, 20, 20], center = true);\n}\n`;
        }
        return `translate([${px}, ${py}, 0]) cube([20, 20, 20], center = true);\n`;
      },
      nodeTemplate: (className: string) => {
        const low = className.toLowerCase();
        if (low === "cylinder") return `cylinder(h = 20, r = 10, center = true);\n`;
        if (low === "sphere") return `sphere(r = 10);\n`;
        return `cube([20, 20, 20], center = true);\n`;
      },
    },
  },

  // IDE and AI agent actions for 3D CSG evaluation and ISO 10303 STEP export
  actions: [
    {
      id: "preview_csg",
      title: "Preview 3D CSG Model",
      description: "Evaluates constructive solid geometry boolean trees and renders 3D polygonal meshes.",
      category: "geometry",
      execute: async (
        ctx: ScadLspActionContext,
        params?: { documentText?: string | undefined; uri?: string | undefined },
      ) => {
        const { uri, source, rootNode } = await resolveScadSourceAndRoot(ctx, params);
        if (!source) {
          throw new Error("No OpenSCAD source code found to evaluate.");
        }

        // Evaluate the CST into a normalized CSG Solid tree
        let solid: Solid | null = null;
        if (rootNode) {
          const { ScadEvaluator } = await import("./evaluator.js");
          const evaluator = new ScadEvaluator();
          solid = evaluator.evaluate(rootNode);
        } else {
          const { compileScadToSolid } = await import("./index.js");
          solid = await compileScadToSolid(source);
        }

        if (!solid) {
          throw new Error("Failed to evaluate OpenSCAD CSG solid geometry.");
        }

        const { compileToStep } = await import("@modelscript/cad");
        const { extractScadCadComponents } = await import("./index.js");
        const step = compileToStep(solid);
        const components = await extractScadCadComponents(source, rootNode, uri);
        const filename = uri ? uri.split("/").pop() || "model" : "model";
        const name = filename.replace(/\.[^/.]+$/, "");

        return {
          success: true,
          name,
          step,
          solid,
          components,
          uri,
        };
      },
      ui: {
        editorTitle: {
          icon: "$(package)",
          group: "navigation@0",
        },
        explorerContextMenu: {
          group: "modelscript_run@0",
        },
        languageModelTool: {
          name: "scad_preview_csg",
          displayName: "Preview OpenSCAD CSG Model",
          modelDescription: "Evaluates CSG booleans and renders 3D geometry from OpenSCAD source.",
        },
      },
    },
    {
      id: "export_step",
      title: "Export Shape to STEP CAD (.step)",
      description: "Converts OpenSCAD boundary representations into standard ISO 10303 STEP solid bodies.",
      category: "export",
      execute: async (
        ctx: ScadLspActionContext,
        params?: { documentText?: string | undefined; uri?: string | undefined },
      ) => {
        const { rootNode, source } = await resolveScadSourceAndRoot(ctx, params);
        if (!source) {
          throw new Error("No OpenSCAD source code found to export.");
        }

        let solid: Solid | null = null;
        if (rootNode) {
          const { ScadEvaluator } = await import("./evaluator.js");
          const evaluator = new ScadEvaluator();
          solid = evaluator.evaluate(rootNode);
        } else {
          const { compileScadToSolid } = await import("./index.js");
          solid = await compileScadToSolid(source);
        }

        if (!solid) {
          throw new Error("Failed to compile OpenSCAD to solid geometry.");
        }

        const filename = ctx.uri ? ctx.uri.split("/").pop() || "model" : "model";
        const name = filename.replace(/\.[^/.]+$/, "");
        const {
          assembly,
          compileAssemblyToAp242Step,
          dirnamePosix,
          parseScadSpoolDirectives,
          part,
          relativePosix,
          resolveStepPairingFromFileMap,
        } = await import("@modelscript/cad");

        const stripUri = (raw: string): string =>
          decodeURIComponent(raw)
            .replace(/^file:\/\//i, "")
            .replace(/\\/g, "/");
        const activePath = ctx.uri ? stripUri(ctx.uri) : `${name}.scad`;
        const scadText =
          ctx.documentText ??
          (ctx.uri ? ctx.documents?.get(ctx.uri)?.getText() : undefined) ??
          (ctx.uri ? ctx.documentManager?.documentTrees?.get(ctx.uri)?.text : undefined) ??
          "";

        const fileMap = new Map<string, string>();
        const pathToUri = new Map<string, string>();
        const registerDoc = (rawUri: string, text?: string): void => {
          const p = stripUri(rawUri);
          pathToUri.set(p, rawUri);
          if (typeof text === "string") fileMap.set(p, text);
        };

        if (scadText) registerDoc(ctx.uri ?? activePath, scadText);

        const unified = (
          ctx.workspaceManager as
            | {
                unifiedWorkspace?:
                  { getAllUris?(): string[]; getDocumentText?(uri: string): string | undefined } | undefined;
              }
            | undefined
        )?.unifiedWorkspace;
        if (unified && typeof unified.getAllUris === "function") {
          for (const u of unified.getAllUris()) {
            if (!/\.(scad|qif|mo|step|stp)$/i.test(u)) continue;
            let txt = typeof unified.getDocumentText === "function" ? unified.getDocumentText(u) : undefined;
            if (!txt && ctx.sharedFs?.read) {
              try {
                txt = await ctx.sharedFs.read(stripUri(u));
              } catch {
                /* ignore unread workspace files */
              }
            }
            registerDoc(u, txt ?? "");
          }
        }
        if (typeof ctx.documentManager?.documents?.all === "function") {
          for (const d of ctx.documentManager.documents.all()) {
            if (/\.(scad|qif|mo|step|stp)$/i.test(d.uri)) {
              registerDoc(d.uri, d.getText());
            }
          }
        }

        const pairing = fileMap.size > 0 ? resolveStepPairingFromFileMap(fileMap, activePath) : null;
        const qifPath = pairing?.qifPath;
        const qifText = qifPath ? fileMap.get(qifPath) : undefined;
        const qifUri = qifPath ? (pathToUri.get(qifPath) ?? qifPath) : undefined;
        const stepPath = pairing?.stepPath;
        const stepUri = stepPath ? (pathToUri.get(stepPath) ?? stepPath) : undefined;
        const moPath = pairing?.modelicaPath;
        const modelicaUri = moPath ? (pathToUri.get(moPath) ?? moPath) : undefined;

        const compileStepFn = ctx.compileStepFromSources as
          | ((params: {
              scadText: string;
              qifText?: string | undefined;
              assemblyName?: string | undefined;
              scadUri?: string | undefined;
              qifUri?: string | undefined;
              stepUri?: string | undefined;
              modelicaUri?: string | undefined;
            }) => { stepText: string; error?: string | undefined })
          | undefined;

        let step = "";
        if (typeof compileStepFn === "function" && scadText.trim().length > 0) {
          const compiled = compileStepFn({
            scadText,
            ...(qifText ? { qifText } : {}),
            assemblyName: name,
            ...(ctx.uri ? { scadUri: ctx.uri } : {}),
            ...(qifUri ? { qifUri } : {}),
            ...(stepUri ? { stepUri } : {}),
            ...(modelicaUri ? { modelicaUri } : {}),
          });
          if (!compiled.error && compiled.stepText) {
            step = compiled.stepText;
          }
        }
        if (!step) {
          const spools = scadText ? parseScadSpoolDirectives(scadText) : [];
          const stepBaseDir = dirnamePosix(stepPath ?? activePath);
          const namedSolid = solid.name?.trim() ? solid : ({ ...solid, name } as Solid);
          step = compileAssemblyToAp242Step(assembly(name, [part(namedSolid)]), {
            schema: "AP242",
            lengthUnit: "mm",
            preservePartNames: true,
            provenance: {
              version: 1,
              generator: "modelscript-cad",
              assemblyName: name,
              ...(activePath ? { scadSource: relativePosix(stepBaseDir, activePath) } : {}),
              ...(qifPath ? { qifSource: relativePosix(stepBaseDir, qifPath) } : {}),
              ...(moPath ? { modelicaSource: relativePosix(stepBaseDir, moPath) } : {}),
              ...(spools.length > 0 ? { spools } : {}),
            },
          }).stepText;
        }

        return {
          step,
          name,
        };
      },
      ui: {
        editorTitle: {
          icon: "$(export)",
          group: "navigation@2",
        },
        editorContextMenu: {
          group: "2_transform@1",
        },
        explorerContextMenu: {
          group: "modelscript_convert@1",
        },
        languageModelTool: {
          name: "scad_export_step",
          displayName: "Export OpenSCAD to STEP CAD",
          modelDescription: "Converts OpenSCAD shapes into standard STEP CAD (.step) solid geometry.",
        },
      },
    },
  ],

  // Triple Graph Grammar (TGG) rules synchronizing OpenSCAD with SysML v2, STEP, and Modelica
  polyglot: scadPolyglotConfig,

  primitives: {
    nestedComment: { open: "/*", close: "*/" },
    lineComment: "//",
  },

  extras: () => [
    /\s+/,
    semanticToken("comment", /\/\/[^\r\n]*/),
    semanticToken("comment", /\/\*([^*]|\*+[^*/])*\*+\//),
  ],

  rules: {
    SourceFile: ($) => repeat($["Statement"]!),

    Statement: ($) =>
      choice(
        $["IncludeStatement"]!,
        $["UseStatement"]!,
        $["VariableDeclaration"]!,
        $["ModuleDeclaration"]!,
        $["FunctionDeclaration"]!,
        $["IfStatement"]!,
        $["ForStatement"]!,
        $["BlockStatement"]!,
        $["PrefixSolid"]!,
        $["ChainedSolidStatement"]!,
        $["_EmptyStatement"]!,
      ),

    IncludeStatement: ($) => semanticToken("macro", $["INCLUDE_DIRECTIVE"]!),

    UseStatement: ($) => semanticToken("macro", $["USE_DIRECTIVE"]!),

    _EmptyStatement: () => ";",

    BlockStatement: ($) => seq("{", repeat($["Statement"]!), "}"),

    // Variable assignment statement (`name = expr;`) with duplicate-assignment lint query
    VariableDeclaration: ($) =>
      def({
        syntax: seq(
          field("name", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
          semanticToken("operator", "="),
          field("value", $["Expression"]!),
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Variable",
          name: self["name"] ?? "",
        }),
        queries: {
          lint__duplicateVariable: (db: ScadLintDb, self: ScadLintSymbol) => {
            if (!self.name || self.name.startsWith("$")) return null;
            const siblings =
              self.parentId !== null
                ? db.childrenOf(self.parentId)
                : db
                    .byName(self.name)
                    .filter((s: ScadLintSymbol) => s.parentId === null && s.resourceId === self.resourceId);
            const earlier = siblings.find(
              (s: ScadLintSymbol) =>
                s.id !== self.id &&
                s.kind === "Variable" &&
                s.name === self.name &&
                s.resourceId === self.resourceId &&
                (s.startOffset ?? 0) < (self.startOffset ?? 0),
            );
            if (!earlier) return null;
            const nameRange = self.fieldRanges?.["name"];
            return {
              severity: "warning" as const,
              code: "SCAD_DUPLICATE_DECLARATION",
              message: `Variable '${self.name}' is assigned multiple times in the same scope; the last assignment overrides earlier ones.`,
              field: "name",
              startOffset: nameRange?.startOffset ?? self.startOffset,
              endOffset: nameRange?.endOffset ?? (self.startOffset ?? 0) + self.name.length,
            };
          },
        },
      }),

    // Parametric module definition (`module name(params) body`)
    ModuleDeclaration: ($) =>
      def({
        syntax: seq(
          semanticToken("keyword", "module"),
          field("name", semanticToken("class", $["IDENTIFIER"]!, ["declaration"])),
          "(",
          optional(field("parameters", $["ParameterList"]!)),
          ")",
          field("body", $["Statement"]!),
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Module",
          name: self["name"] ?? "",
          exports: ["body"],
        }),
        queries: {
          lint__duplicateModule: (db: ScadLintDb, self: ScadLintSymbol) => {
            if (!self.name) return null;
            const siblings =
              self.parentId !== null
                ? db.childrenOf(self.parentId)
                : db
                    .byName(self.name)
                    .filter((s: ScadLintSymbol) => s.parentId === null && s.resourceId === self.resourceId);
            const earlier = siblings.find(
              (s: ScadLintSymbol) =>
                s.id !== self.id &&
                s.kind === "Module" &&
                s.name === self.name &&
                s.resourceId === self.resourceId &&
                (s.startOffset ?? 0) < (self.startOffset ?? 0),
            );
            if (!earlier) return null;
            const nameRange = self.fieldRanges?.["name"];
            return {
              severity: "error" as const,
              code: "SCAD_DUPLICATE_DECLARATION",
              message: `Duplicate module declaration '${self.name}' in the same scope.`,
              field: "name",
              startOffset: nameRange?.startOffset ?? self.startOffset,
              endOffset: nameRange?.endOffset ?? (self.startOffset ?? 0) + self.name.length,
            };
          },
        },
      }),

    // Pure mathematical function definition (`function name(params) = expr;`)
    FunctionDeclaration: ($) =>
      def({
        syntax: seq(
          semanticToken("keyword", "function"),
          field("name", semanticToken("function", $["IDENTIFIER"]!, ["declaration"])),
          "(",
          optional(field("parameters", $["ParameterList"]!)),
          ")",
          semanticToken("operator", "="),
          field("body", $["Expression"]!),
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Function",
          name: self["name"] ?? "",
        }),
        queries: {
          lint__duplicateFunction: (db: ScadLintDb, self: ScadLintSymbol) => {
            if (!self.name) return null;
            const siblings =
              self.parentId !== null
                ? db.childrenOf(self.parentId)
                : db
                    .byName(self.name)
                    .filter((s: ScadLintSymbol) => s.parentId === null && s.resourceId === self.resourceId);
            const earlier = siblings.find(
              (s: ScadLintSymbol) =>
                s.id !== self.id &&
                s.kind === "Function" &&
                s.name === self.name &&
                s.resourceId === self.resourceId &&
                (s.startOffset ?? 0) < (self.startOffset ?? 0),
            );
            if (!earlier) return null;
            const nameRange = self.fieldRanges?.["name"];
            return {
              severity: "error" as const,
              code: "SCAD_DUPLICATE_DECLARATION",
              message: `Duplicate function declaration '${self.name}' in the same scope.`,
              field: "name",
              startOffset: nameRange?.startOffset ?? self.startOffset,
              endOffset: nameRange?.endOffset ?? (self.startOffset ?? 0) + self.name.length,
            };
          },
        },
      }),

    IfStatement: ($) =>
      choice(
        prec.right(
          1,
          seq(
            semanticToken("keyword", "if"),
            "(",
            field("condition", $["Expression"]!),
            ")",
            field("consequence", $["Statement"]!),
            semanticToken("keyword", "else"),
            field("alternative", $["Statement"]!),
          ),
        ),
        prec.right(
          0,
          seq(
            semanticToken("keyword", "if"),
            "(",
            field("condition", $["Expression"]!),
            ")",
            field("consequence", $["Statement"]!),
          ),
        ),
      ),

    ForStatement: ($) =>
      seq(
        semanticToken("keyword", "for"),
        "(",
        field("var", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("range", $["Expression"]!),
        repeat(
          seq(
            ",",
            field("var", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
            semanticToken("operator", "="),
            field("range", $["Expression"]!),
          ),
        ),
        ")",
        field("body", $["Statement"]!),
      ),

    ParameterList: ($) => seq($["Parameter"]!, repeat(seq(",", $["Parameter"]!))),

    Parameter: ($) =>
      seq(
        field("name", semanticToken("parameter", $["IDENTIFIER"]!, ["declaration"])),
        optional(seq(semanticToken("operator", "="), field("default", $["Expression"]!))),
      ),

    ArgumentList: ($) => seq($["Argument"]!, repeat(seq(",", $["Argument"]!))),

    Argument: ($) =>
      choice(
        seq(
          field("name", semanticToken("parameter", $["IDENTIFIER"]!)),
          semanticToken("operator", "="),
          field("value", $["Expression"]!),
        ),
        field("value", $["Expression"]!),
      ),

    // ── Solid Statements & Hybrid Chaining ─────────────────────────────────

    // Traditional OpenSCAD prefix operator syntax (`translate(...) rotate(...) cube(...);` or `my_mod(...) { ... }`)
    PrefixSolid: ($) =>
      choice(
        seq(
          field("operator", choice($["TransformOp"]!, $["BooleanOp"]!, $["TagPortOp"]!, $["LinearExtrudeOp"]!)),
          field("child", $["Statement"]!),
        ),
        seq(field("operator", $["ModuleInstantiation"]!), field("child", $["OperatorChildStatement"]!)),
      ),

    OperatorChildStatement: ($) =>
      choice(
        $["BlockStatement"]!,
        $["PrefixSolid"]!,
        $["ChainedSolidStatement"]!,
        $["ForStatement"]!,
        $["IfStatement"]!,
      ),

    TransformOp: ($) =>
      choice(
        seq(semanticToken("function", "translate"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "rotate"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "scale"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "mirror"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "multmatrix"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "color"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "offset"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
      ),

    LinearExtrudeOp: ($) =>
      choice(
        seq(semanticToken("function", "linear_extrude"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "rotate_extrude"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
      ),

    BooleanOp: ($) =>
      choice(
        seq(semanticToken("function", "union"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "difference"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "intersection"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "hull"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
        seq(semanticToken("function", "minkowski"), "(", optional(field("args", $["ArgumentList"]!)), ")"),
      ),

    // ModelScript extension for tagging boundary patches/ports on 3D solids
    TagPortOp: ($) =>
      def({
        syntax: seq(semanticToken("function", "tag_port"), "(", field("args", $["ArgumentList"]!), ")"),
        symbol: (self: Record<string, string>) => ({
          kind: "TaggedPort",
          name: self["args"] ?? "",
        }),
      }),

    // Fluent method-chained solid syntax (`cube([10, 10, 10]).translate([0, 0, 5]).fillet(1);`)
    ChainedSolidStatement: ($) => seq(field("solid", $["ChainedSolid"]!), ";"),

    ChainedSolid: ($) => seq(field("receiver", $["PrimarySolid"]!), repeat(field("method", $["MethodCall"]!))),

    MethodCall: ($) => seq(".", field("name", $["MethodName"]!), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    MethodName: ($) =>
      semanticToken(
        "function",
        choice(
          $["IDENTIFIER"]!,
          "translate",
          "rotate",
          "scale",
          "mirror",
          "multmatrix",
          "color",
          "offset",
          "fillet",
          "chamfer",
        ),
      ),

    PrimarySolid: ($) =>
      choice(
        $["CubePrimitive"]!,
        $["CylinderPrimitive"]!,
        $["SpherePrimitive"]!,
        $["PolyhedronPrimitive"]!,
        $["PolygonPrimitive"]!,
        $["CirclePrimitive"]!,
        $["SquarePrimitive"]!,
        $["ModuleInstantiation"]!,
      ),

    CubePrimitive: ($) => seq(semanticToken("function", "cube"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    CylinderPrimitive: ($) =>
      seq(semanticToken("function", "cylinder"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    SpherePrimitive: ($) =>
      seq(semanticToken("function", "sphere"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    PolyhedronPrimitive: ($) =>
      seq(semanticToken("function", "polyhedron"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    PolygonPrimitive: ($) =>
      seq(semanticToken("function", "polygon"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    CirclePrimitive: ($) =>
      seq(semanticToken("function", "circle"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    SquarePrimitive: ($) =>
      seq(semanticToken("function", "square"), "(", optional(field("args", $["ArgumentList"]!)), ")"),

    ModuleInstantiation: ($) =>
      ref({
        syntax: seq(
          field("name", semanticToken("function", $["IDENTIFIER"]!)),
          "(",
          optional(field("args", $["ArgumentList"]!)),
          ")",
        ),
        name: (self: Record<string, string>) => self["name"] ?? "",
        targetKinds: ["Module", "Class", "Definition", "Function"],
        resolve: "lexical",
      }),

    // ── Expressions ────────────────────────────────────────────────────────

    Expression: ($) =>
      choice(
        $["LetExpression"]!,
        $["ConditionalExpression"]!,
        $["BinaryExpression"]!,
        $["UnaryExpression"]!,
        $["PostfixExpression"]!,
        $["PrimaryExpression"]!,
      ),

    LetExpression: ($) =>
      prec.right(
        PREC.CONDITIONAL,
        seq(
          semanticToken("keyword", "let"),
          "(",
          optional(field("bindings", $["ArgumentList"]!)),
          ")",
          field("body", $["Expression"]!),
        ),
      ),

    ListComprehension: ($) =>
      seq(
        semanticToken("keyword", "for"),
        "(",
        field("var", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("range", $["Expression"]!),
        repeat(
          seq(
            ",",
            field("var", semanticToken("variable", $["IDENTIFIER"]!, ["declaration"])),
            semanticToken("operator", "="),
            field("range", $["Expression"]!),
          ),
        ),
        ")",
        optional(seq(semanticToken("keyword", "if"), "(", field("condition", $["Expression"]!), ")")),
        field("body", $["Expression"]!),
      ),

    ConditionalExpression: ($) =>
      prec.right(
        PREC.CONDITIONAL,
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
          PREC.OR,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", "||")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          PREC.AND,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", "&&")),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          PREC.EQUALITY,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", choice("==", "!="))),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          PREC.RELATIONAL,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", choice("<", "<=", ">", ">="))),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          PREC.ADDITIVE,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", choice("+", "-"))),
            field("right", $["Expression"]!),
          ),
        ),
        prec.left(
          PREC.MULTIPLICATIVE,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", choice("*", "/", "%"))),
            field("right", $["Expression"]!),
          ),
        ),
        prec.right(
          PREC.POWER,
          seq(
            field("left", $["Expression"]!),
            field("operator", semanticToken("operator", "^")),
            field("right", $["Expression"]!),
          ),
        ),
      ),

    UnaryExpression: ($) =>
      prec(
        PREC.UNARY,
        seq(field("operator", semanticToken("operator", choice("!", "-", "+"))), field("operand", $["Expression"]!)),
      ),

    PostfixExpression: ($) =>
      choice(
        prec(PREC.POSTFIX, seq(field("operand", $["Expression"]!), "[", field("index", $["Expression"]!), "]")),
        prec(
          PREC.POSTFIX,
          seq(field("function", $["Expression"]!), "(", optional(field("arguments", $["ArgumentList"]!)), ")"),
        ),
      ),

    PrimaryExpression: ($) =>
      choice(
        $["NUMBER"]!,
        $["STRING"]!,
        $["BOOLEAN"]!,
        $["UNDEF"]!,
        $["IDENTIFIER"]!,
        $["VectorLiteral"]!,
        $["RangeLiteral"]!,
        $["ParenthesizedExpression"]!,
      ),

    ParenthesizedExpression: ($) => seq("(", field("expression", $["Expression"]!), ")"),

    VectorLiteral: ($) =>
      seq(
        "[",
        optional(
          seq(
            choice($["ListComprehension"]!, $["Expression"]!),
            repeat(seq(",", choice($["ListComprehension"]!, $["Expression"]!))),
          ),
        ),
        "]",
      ),

    RangeLiteral: ($) =>
      seq(
        "[",
        field("start", $["Expression"]!),
        semanticToken("operator", ":"),
        choice(
          seq(field("step", $["Expression"]!), semanticToken("operator", ":"), field("end", $["Expression"]!)),
          field("end", $["Expression"]!),
        ),
        "]",
      ),

    // ── Terminals ──────────────────────────────────────────────────────────

    INCLUDE_DIRECTIVE: () => semanticToken("macro", /include[ \t]*<[^>\r\n]+>/),

    USE_DIRECTIVE: () => semanticToken("macro", /use[ \t]*<[^>\r\n]+>/),

    IDENTIFIER: () => semanticToken("variable", /\$?[a-zA-Z_][a-zA-Z0-9_]*/),

    NUMBER: () => semanticToken("number", /[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?/),

    STRING: () => semanticToken("string", /"([^"\\]|\\.)*"/),

    BOOLEAN: () => semanticToken("keyword", choice("true", "false")),

    UNDEF: () => semanticToken("keyword", "undef"),
  },
});

export default scadLanguage;
