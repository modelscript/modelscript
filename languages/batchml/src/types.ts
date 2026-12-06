// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/batchml — ANSI/ISA-88 BatchML / B2MML Master Recipe AST & Data Types.
 */

export interface BatchmlRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface BatchmlParameter {
  id: string;
  description?: string | undefined;
  parameterType?: string | undefined;
  value?: string | number | undefined;
  unitOfMeasure?: string | undefined;
  range?: BatchmlRange | undefined;
}

export interface BatchmlEquipmentRequirement {
  id: string;
  constraint?: string | undefined;
  description?: string | undefined;
  unitClass?: string | undefined;
  range?: BatchmlRange | undefined;
}

export interface BatchmlStep {
  id: string;
  recipeElementId?: string | undefined;
  recipeElementType?: string | undefined;
  description?: string | undefined;
  durationSeconds?: number | undefined;
  equipmentRequirementId?: string | undefined;
  range?: BatchmlRange | undefined;
}

export interface BatchmlTransition {
  id: string;
  condition?: string | undefined;
  fromIds: string[];
  toIds: string[];
  range?: BatchmlRange | undefined;
}

export interface BatchmlRecipeElement {
  id: string;
  description?: string | undefined;
  recipeElementType: string;
  equipmentRequirementIds: string[];
  parameters: BatchmlParameter[];
  steps: BatchmlStep[];
  transitions: BatchmlTransition[];
  childElements: BatchmlRecipeElement[];
  range?: BatchmlRange | undefined;
}

export interface BatchmlMasterRecipe {
  id: string;
  version?: string | undefined;
  description?: string | undefined;
  productName?: string | undefined;
  equipmentRequirements: BatchmlEquipmentRequirement[];
  parameters: BatchmlParameter[];
  steps: BatchmlStep[];
  transitions: BatchmlTransition[];
  recipeElements: BatchmlRecipeElement[];
  range?: BatchmlRange | undefined;
}

export interface BatchmlDocument {
  recipes: BatchmlMasterRecipe[];
  sourceFile?: string | undefined;
}
