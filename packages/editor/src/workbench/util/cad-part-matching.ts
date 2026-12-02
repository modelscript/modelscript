// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramNode } from "./lsp-bridge";

function isNonSyntheticDiagramNode(node: DiagramNode | null | undefined): node is DiagramNode {
  if (!node?.id) return false;
  return (
    !node.id.startsWith("__diagram_") && !node.id.startsWith("solder_dot_") && !node.id.startsWith("wire_crossing_")
  );
}

/**
 * Matches a 3D CAD / multibody part name to its corresponding 2D diagram node
 * across Modelica, URDF, USD, SysML, and other polyglot languages.
 */
export function findDiagramNodeForCadPart(
  partName: string,
  nodes: readonly DiagramNode[] | null | undefined,
  displayName?: string,
): DiagramNode | undefined {
  if (!partName || !nodes || nodes.length === 0) return undefined;

  const exactMap = new Map<string, DiagramNode>();
  const lowerMap = new Map<string, DiagramNode>();

  for (const node of nodes) {
    if (!isNonSyntheticDiagramNode(node)) continue;
    const keys = [node.id, node.properties?.name].filter((k): k is string => Boolean(k));
    for (const key of keys) {
      if (!exactMap.has(key)) exactMap.set(key, node);
      const lower = key.toLowerCase();
      if (!lowerMap.has(lower)) lowerMap.set(lower, node);
    }
  }

  if (exactMap.size === 0) return undefined;

  const candidates: string[] = [];
  const pushCandidate = (candidate: string | undefined) => {
    if (candidate && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  };

  pushCandidate(partName);
  if (displayName && displayName !== partName) {
    pushCandidate(displayName);
  }

  // Dot-separated prefixes from longest to shortest (e.g. arm.upperLink.shape -> arm.upperLink -> arm)
  let dotIdx = partName.lastIndexOf(".");
  while (dotIdx > 0) {
    pushCandidate(partName.slice(0, dotIdx));
    dotIdx = partName.lastIndexOf(".", dotIdx - 1);
  }

  // Slash-separated or colon-separated segments (e.g. URDF link_1/visual_0 -> link_1, USD /World/Arm/UpperArm -> UpperArm)
  const pathSegments = partName.split(/[/:]+/).filter(Boolean);
  if (pathSegments.length > 0) {
    pushCandidate(pathSegments[0]);
    pushCandidate(pathSegments[pathSegments.length - 1]);
  }

  for (const candidate of candidates) {
    const match = exactMap.get(candidate);
    if (match) return match;
  }

  for (const candidate of candidates) {
    const match = lowerMap.get(candidate.toLowerCase());
    if (match) return match;
  }

  return undefined;
}
