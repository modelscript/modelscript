// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — RFD tNavigator Reservoir Simulation & Assisted History Matching AST Types.
 *
 * Extends @modelscript/eclipse ECLIPSE 100/300 reservoir decks with tNavigator ARITHMETIC,
 * USER_FUNCTION, UNCERTAINTY / HM_PARAMETER, HM_OBJECTIVE, and PYTHON_SCRIPT blocks.
 */

import type { EclipseDeck, EclipseRange } from "@modelscript/eclipse";

export type TNavigatorDistribution = "UNIFORM" | "NORMAL" | "LOGNORMAL" | "TRIANGULAR";

export interface TNavigatorUncertaintyParam {
  name: string;
  targetProperty: string;
  distribution: TNavigatorDistribution;
  min: number;
  max: number;
  mean?: number | undefined;
  stdDev?: number | undefined;
  mode?: number | undefined;
  range?: EclipseRange | undefined;
}

export type TNavigatorHmMetric = "WOPR" | "WWPR" | "WGPR" | "WBHP" | "FOPR" | "FPR";

export interface TNavigatorHmObjective {
  name: string;
  wellName?: string | undefined;
  metric: TNavigatorHmMetric;
  observedValue: number;
  weight: number;
  range?: EclipseRange | undefined;
}

export interface TNavigatorArithmeticExpr {
  targetArray: string;
  expression: string;
  range?: EclipseRange | undefined;
}

export interface TNavigatorUserFunction {
  name: string;
  args: string[];
  body: string;
  range?: EclipseRange | undefined;
}

export interface TNavigatorDeck {
  eclipse: EclipseDeck;
  arithmeticBlocks: TNavigatorArithmeticExpr[];
  userFunctions: TNavigatorUserFunction[];
  uncertaintyParams: TNavigatorUncertaintyParam[];
  hmObjectives: TNavigatorHmObjective[];
  workflowScripts: string[];
  emptyArithmeticRanges?: EclipseRange[] | undefined;
  unclosedWorkflowRanges?: EclipseRange[] | undefined;
}
