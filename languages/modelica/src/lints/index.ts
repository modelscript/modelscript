// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module lints
 *
 * Central barrel for Modelica CST-level compiler lints (`CompilerLint`),
 * homotopy continuation synthesis helpers, and linear-memory AST inspection
 * utilities.
 */

import type { CompilerLint } from "@modelscript/dsl";
import { modelicaConnectionLints } from "./connections-streams.js";
import { modelicaDocResourceLints } from "./documentation-resources.js";
import { modelicaHierarchyLints } from "./hierarchy-variability.js";
import { modelicaPedanticAnnotationLints, runModelicaPedanticSotaLints } from "./pedantic-annotations.js";
import { modelicaSyncLints } from "./synchronous-clocks.js";
import { modelicaSyntaxLints } from "./syntax-placement.js";
import { modelicaTypeLints } from "./types-expressions.js";

import {
  getComponentUnit,
  getDottedVariableType,
  getExpressionVariability,
  getFlowVariableCount,
  getVariableTypeInClass,
  getVariableUnitInClass,
  hasUnitInClass,
  inferExprType,
  inferExprUnit,
  isClassKind,
  isExpandableConnector,
  isTypeCompatible,
  resolveComplexName,
  resolveComponentClassDefinition,
  type ModelicaGrammarSymbols,
} from "./helpers.js";

export {
  getComponentUnit,
  getDottedVariableType,
  getExpressionVariability,
  getFlowVariableCount,
  getVariableTypeInClass,
  getVariableUnitInClass,
  hasUnitInClass,
  inferExprType,
  inferExprUnit,
  isClassKind,
  isExpandableConnector,
  isTypeCompatible,
  modelicaConnectionLints,
  modelicaDocResourceLints,
  modelicaHierarchyLints,
  modelicaPedanticAnnotationLints,
  modelicaSyncLints,
  modelicaSyntaxLints,
  modelicaTypeLints,
  resolveComplexName,
  resolveComponentClassDefinition,
  runModelicaPedanticSotaLints,
  type ModelicaGrammarSymbols,
};

export {
  deriveSimplification,
  findNonlinearTermsInCst,
  type HomotopyCstNode,
  type NonlinearTermInfo,
} from "./homotopy-synthesis.js";

/**
 * Combined registry of all linear-memory CST `CompilerLint` rules for Modelica 3.x,
 * merging syntax/placement, type/expression, hierarchy/variability, connection/stream,
 * documentation/resource, and synchronous clock rules.
 */
export const allModelicaLints: Record<string, CompilerLint> = {
  ...modelicaSyntaxLints,
  ...modelicaTypeLints,
  ...modelicaHierarchyLints,
  ...modelicaConnectionLints,
  ...modelicaSyncLints,
  ...modelicaDocResourceLints,
  ...modelicaPedanticAnnotationLints,
};
