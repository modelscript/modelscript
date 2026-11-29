// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared types for the polyglot CST/Unparser multi-fault catalog and stacking engine.
 */

export type FaultCategory = "syntax" | "semantic" | "type" | "physics" | "topology" | "digital-thread";

export interface FaultAnchorSpec {
  /** CST node types to search for (in priority order) when a parsed CST is available. */
  cstNodeTypes?: readonly string[] | undefined;
  /** Optional regex that the matched CST node's text must satisfy. */
  cstNodeTextPattern?: RegExp | undefined;
  /** Which matching CST node to select (default: "last"). */
  occurrence?: "first" | "last" | undefined;
  /**
   * Where relative to the matched CST node to place the edit:
   * - "after-open": immediately after the first line / opening delimiter of the node
   * - "before-close": immediately before the closing token/line of the node
   * - "after": immediately after the node
   * - "before": immediately before the node
   * - "replace-match": replace `replacePattern` inside the matched node
   */
  position: "after-open" | "before-close" | "after" | "before" | "replace-match";
  /** Optional regex fallback to locate the anchor in source text if CST node is absent. */
  fallbackRegex?: RegExp | undefined;
  /** For "replace-match": regex inside the node/source to replace. */
  replacePattern?: RegExp | undefined;
  /** Snippet to insert or replacement text. */
  snippet: string;
}

export interface FaultDefinition {
  id: string;
  title: string;
  description: string;
  category: FaultCategory;
  code?: string | undefined;
  anchor: FaultAnchorSpec;
}

export interface AppliedFaultSummary {
  id: string;
  title: string;
  category: FaultCategory;
  code?: string | undefined;
  usedCst: boolean;
}

export interface StackedFaultResult {
  code: string;
  applied: AppliedFaultSummary[];
  label: string;
}
