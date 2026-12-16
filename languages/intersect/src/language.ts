// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, extendLanguage, language, semanticToken, type ActionExecutionContext } from "@modelscript/dsl";
import { eclipseLanguage } from "@modelscript/eclipse";
import { registerBuiltInIntersectLibrarySync } from "./catalog/library-package-adapter.js";
import { lowerIntersectToDae } from "./dae/intersect-to-dae.js";
import { canIndexIntersect, indexIntersectDocument } from "./indexing.js";
import { lintIntersect } from "./lints/index.js";
import { parseIntersect } from "./parser/intersect-parser.js";
import { intersectToModelica } from "./projections/intersect-to-modelica.js";
import { solveIntersectReservoir, type IntersectSolverOptions } from "./solvers/intersect-solver.js";
import { intersectPolyglotConfig } from "./tgg/index.js";

/**
 * ModelScript Schlumberger INTERSECT (.ixf, .ixpy, .data) Language Definition.
 *
 * Extends @modelscript/eclipse with IXF structured field-management blocks and
 * embedded/standalone IxPy Python scripting support.
 */
const extendedOptions = extendLanguage(eclipseLanguage, {
  name: "intersect",
  sourceUrl: import.meta.url,
  fileExtensions: [".ixf", ".ixpy", ".data"],
  maturity: "experimental",
  indexing: {
    indexFile: indexIntersectDocument,
    canIndex: canIndexIntersect,
  },
  lsp: {
    fileExtensions: [".ixf", ".ixpy", ".data"],
  },
  ui: {
    toolbarButtons: [
      {
        id: "intersectReservoirSolve",
        label: "Solve INTERSECT Reservoir",
        shortLabel: "Solve INTERSECT",
        tooltip: "Solve INTERSECT Reservoir Depletion",
        icon: "play",
        views: ["diagram", "inspector"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "intersect_reservoir_solve",
      },
      {
        id: "intersectToDae",
        label: "Lower INTERSECT to DAE",
        shortLabel: "Lower INTERSECT",
        tooltip: "Lower INTERSECT to DAE",
        icon: "stack",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "intersect_to_dae",
      },
      {
        id: "intersectToModelica",
        label: "Project INTERSECT to Modelica",
        shortLabel: "Project INTERSECT",
        tooltip: "Project INTERSECT to Modelica",
        icon: "export",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "intersect_to_modelica",
      },
      {
        id: "lintIntersect",
        label: "Lint INTERSECT Deck",
        shortLabel: "Lint INTERSECT",
        tooltip: "Lint INTERSECT Deck",
        icon: "shield-check",
        views: ["*"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "lint_intersect",
      },
    ],
  },
  rules: {
    DeckKeyword: () =>
      semanticToken(
        "keyword",
        choice(
          "RUNSPEC",
          "TITLE",
          "DIMENS",
          "GRID",
          "EDIT",
          "PROPS",
          "REGIONS",
          "SOLUTION",
          "SUMMARY",
          "SCHEDULE",
          "END",
          "OIL",
          "WATER",
          "GAS",
          "DISGAS",
          "VAPOIL",
          "METRIC",
          "FIELD",
          "LAB",
          "DX",
          "DY",
          "DZ",
          "TOPS",
          "PORO",
          "PERMX",
          "PERMY",
          "PERMZ",
          "EQUIL",
          "WELSPECS",
          "COMPDAT",
          "WCONPROD",
          "WCONINJE",
          "GRUPTREE",
          "TSTEP",
          "DATES",
          "MODEL_DEFINITION",
          "FIELD_MANAGEMENT",
          "RESERVOIR_MODEL",
          "SURFACE_NETWORK",
          "WELL_CONSTRAINT",
          "FM_ACTION",
          "START_PYTHON",
          "END_PYTHON",
          "IXPY",
        ),
      ),
  },
  actions: [
    {
      id: "lint_intersect",
      title: "Lint INTERSECT Reservoir Deck",
      description: "Validates ECLIPSE reservoir rules plus IXF blocks and IxPy field-management scripts.",
      category: "query",
      ui: {
        editorTitle: {
          icon: "$(check)",
          group: "navigation@0",
        },
        explorerContextMenu: {
          group: "modelscript_run@0",
        },
        languageModelTool: {
          name: "intersect_lint",
          displayName: "Lint INTERSECT Reservoir Deck",
          modelDescription:
            "Lints INTERSECT (.ixf, .ixpy, .data) files for undefined IxPy well/group refs, invalid constraints, and empty IXF blocks.",
        },
      },
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return [];
        const parsed = parseIntersect(text);
        return lintIntersect(parsed);
      },
    },
    {
      id: "intersect_reservoir_solve",
      title: "Solve INTERSECT Reservoir Depletion",
      description: "Solves 3D TPFA multiphase Darcy flow and IxPy field-management constraints.",
      category: "simulate",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; options?: IntersectSolverOptions | undefined },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const deck = parseIntersect(text);
        return solveIntersectReservoir(deck, params?.options);
      },
    },
    {
      id: "intersect_to_dae",
      title: "Lower INTERSECT to DAE",
      description: "Compiles INTERSECT reservoir dynamics and IxPy FM constraints into DAEBuilder linear memory.",
      category: "transform",
      execute: async (ctx: ActionExecutionContext, params: { documentText?: string | undefined }) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return null;
        const parsed = parseIntersect(text);
        const dae = lowerIntersectToDae(parsed);
        return {
          modelName: parsed.eclipse.title || "IntersectReservoir",
          variableCount: dae.variables().length,
          equationCount: dae.equations().length,
        };
      },
    },
    {
      id: "intersect_to_modelica",
      title: "Project INTERSECT to Modelica",
      description: "Synthesizes Modelica 3.x porous media reservoir model with IxPy field-management parameters.",
      category: "export",
      execute: async (
        ctx: ActionExecutionContext,
        params: { documentText?: string | undefined; modelName?: string },
      ) => {
        const text = params?.documentText ?? ctx?.documentText;
        if (!text) return "";
        const parsed = parseIntersect(text);
        return intersectToModelica(parsed, params?.modelName);
      },
    },
  ],
});

extendedOptions.polyglot = intersectPolyglotConfig;

export const intersectLanguage = language(extendedOptions);

export default intersectLanguage;

// Auto-register cleanroom standard library in globalLibraryRegistry (zero-I/O).
registerBuiltInIntersectLibrarySync();
