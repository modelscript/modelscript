// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — Schlumberger INTERSECT (.ixf, .ixpy, .data) Reservoir AST & Data Types.
 *
 * Extends @modelscript/eclipse deck structures with structured IXF blocks and embedded/standalone
 * IxPy Python field-management scripts.
 */

import type { EclipseDeck, EclipseRange } from "@modelscript/eclipse/types";

export type IntersectRange = EclipseRange;

export type IxPyConstraintType =
  "BHP" | "THP" | "ORAT" | "WRAT" | "GRAT" | "LRAT" | "RATE" | "WATER_CUT" | "GOR" | "CUSTOM";

export interface IxPyConstraint {
  target: string;
  targetKind: "well" | "group" | "field";
  constraintType: IxPyConstraintType;
  value: number;
  unit?: string | undefined;
  range?: IntersectRange | undefined;
}

export interface IxPyAction {
  id?: string | undefined;
  target: string;
  actionType: string;
  condition?: string | undefined;
  value?: number | string | undefined;
  range?: IntersectRange | undefined;
}

export interface IxPyScript {
  name: string;
  source: string;
  wellRefs: string[];
  groupRefs: string[];
  constraints: IxPyConstraint[];
  actions: IxPyAction[];
  range?: IntersectRange | undefined;
  isStandalone?: boolean | undefined;
}

export type IxfBlockKind =
  | "MODEL_DEFINITION"
  | "FIELD_MANAGEMENT"
  | "RESERVOIR_MODEL"
  | "SURFACE_NETWORK"
  | "WELL_CONSTRAINT"
  | "FM_ACTION"
  | "WELL"
  | "GROUP"
  | (string & {});

export interface IxfBlock {
  kind: IxfBlockKind;
  name: string;
  properties: Record<string, string | number | boolean>;
  body: string;
  isEmpty: boolean;
  children: IxfBlock[];
  range?: IntersectRange | undefined;
}

export interface IntersectDeck {
  eclipse: EclipseDeck;
  format: "data" | "ixf";
  isStandaloneIxpy?: boolean | undefined;
  ixfBlocks: IxfBlock[];
  ixpyScripts: IxPyScript[];
  groups: Set<string>;
  ixfWells: Set<string>;
  unclosedPythonBlocks: IntersectRange[];
  sourceFile?: string | undefined;
}
