// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — COBRA JSON & Escher Genome-Scale Metabolic Model AST & Data Types.
 */

export interface CobraRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface CobraMetabolite {
  id: string;
  name?: string | undefined;
  compartment: string;
  formula?: string | undefined;
  charge?: number | undefined;
  initialConcentration?: number | undefined;
  notes?: Record<string, unknown> | undefined;
  annotation?: Record<string, unknown> | undefined;
  range?: CobraRange | undefined;
}

export interface CobraReaction {
  id: string;
  name?: string | undefined;
  metabolites: Record<string, number>;
  lower_bound: number;
  upper_bound: number;
  objective_coefficient: number;
  gene_reaction_rule?: string | undefined;
  subsystem?: string | undefined;
  notes?: Record<string, unknown> | undefined;
  annotation?: Record<string, unknown> | undefined;
  range?: CobraRange | undefined;
}

export interface CobraGene {
  id: string;
  name?: string | undefined;
  functional?: boolean | undefined;
  notes?: Record<string, unknown> | undefined;
  annotation?: Record<string, unknown> | undefined;
  range?: CobraRange | undefined;
}

export interface CobraDocument {
  sourceFile?: string | undefined;
  format: "cobra-json" | "escher-json";
  id: string;
  name?: string | undefined;
  version?: string | undefined;
  compartments: Record<string, string>;
  metabolites: CobraMetabolite[];
  reactions: CobraReaction[];
  genes: CobraGene[];
  metaboliteMap: Map<string, CobraMetabolite>;
  reactionMap: Map<string, CobraReaction>;
  geneMap: Map<string, CobraGene>;
  duplicateMetaboliteIds: string[];
  duplicateReactionIds: string[];
  parseError?: string | undefined;
  parseErrorRange?: CobraRange | undefined;
}
