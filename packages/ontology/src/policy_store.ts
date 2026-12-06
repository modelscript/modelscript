// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Workspace SHACL Policy Store (`.modelscript/policies.shacl.json`).
 *
 * Enables persisting and merging project-specific compliance rules authored via MCP or CI
 * into the standard SHACL validation pipeline.
 */

import type { SHACLNodeShape, SHACLPropertyShape } from "./owl2-types.js";

export interface WorkspaceShaclPolicyEntry {
  readonly policyId: string;
  readonly description: string;
  readonly standardRef?: string | undefined;
  readonly targetClass: string;
  readonly propertyShapes: readonly SHACLPropertyShape[];
  readonly enabled?: boolean | undefined;
}

export interface WorkspaceShaclPolicyDocument {
  readonly schemaVersion: "1.0";
  readonly policies: readonly WorkspaceShaclPolicyEntry[];
}

export function parseWorkspaceShaclPolicies(jsonText: string): WorkspaceShaclPolicyDocument {
  const parsed = JSON.parse(jsonText) as Partial<WorkspaceShaclPolicyDocument>;
  const policies = Array.isArray(parsed.policies) ? parsed.policies : [];
  return {
    schemaVersion: "1.0",
    policies,
  };
}

export function serializeWorkspaceShaclPolicies(doc: WorkspaceShaclPolicyDocument): string {
  return JSON.stringify(doc, null, 2);
}

export function mergeWorkspaceShaclShapes(
  baseShapes: readonly SHACLNodeShape[],
  doc: WorkspaceShaclPolicyDocument,
): SHACLNodeShape[] {
  const out: SHACLNodeShape[] = [...baseShapes];
  for (const policy of doc.policies) {
    if (policy.enabled === false) continue;
    out.push({
      targetClass: policy.targetClass,
      propertyShapes: policy.propertyShapes,
    });
  }
  return out;
}
