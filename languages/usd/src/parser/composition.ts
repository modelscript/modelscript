// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — Workspace-Aware OpenUSD LIVRPS Composition Engine.
 *
 * Resolves OpenUSD composition arcs in LIVRPS strength order:
 *   Local (root layer + subLayers + in-stage `over`) >
 *   Inherits (`inherits`) >
 *   VariantSets (`variantSet` + `variants` selections) >
 *   References (`references = @asset@` / `<prim>`) >
 *   Payloads (`payload = @asset@` / `<prim>`) >
 *   Specializes (`specializes`).
 */

import type { UsdAttribute, UsdPrim, UsdRelationship, UsdStage, UsdStageMetadata, UsdVariantBranch } from "../types.js";
import { parseUsd } from "./usd-parser.js";

export type UsdAssetResolver = (assetPath: string) => string | Uint8Array | undefined;

function cleanAssetKey(raw: string): string {
  return raw.trim().replace(/^@|@$/g, "").trim();
}

function normalizeAssetVisitKey(assetPath: string): string {
  return cleanAssetKey(assetPath)
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
}

function lookupAsset(
  rawAssetPath: string,
  resolveAsset?: UsdAssetResolver,
): { key: string; content: string | Uint8Array } | null {
  if (!resolveAsset) return null;
  const cleaned = cleanAssetKey(rawAssetPath);
  if (!cleaned) return null;

  const candidates = [cleaned];
  if (cleaned.startsWith("./")) {
    candidates.push(cleaned.slice(2));
  } else if (!cleaned.startsWith("/")) {
    candidates.push(`./${cleaned}`);
  }

  for (const candidate of candidates) {
    const res = resolveAsset(candidate);
    if (res !== undefined) {
      return { key: normalizeAssetVisitKey(cleaned), content: res };
    }
  }
  return null;
}

function cloneAttribute(attr: UsdAttribute): UsdAttribute {
  return {
    ...attr,
    ...(attr.timeSamples ? { timeSamples: new Map(attr.timeSamples) } : {}),
    ...(attr.metadata ? { metadata: { ...attr.metadata } } : {}),
  };
}

function cloneRelationship(rel: UsdRelationship): UsdRelationship {
  return {
    ...rel,
    targets: [...rel.targets],
  };
}

function cloneVariantBranch(branch: UsdVariantBranch): UsdVariantBranch {
  const clonedChildren = new Map<string, UsdPrim>();
  for (const [k, child] of branch.children.entries()) {
    clonedChildren.set(k, clonePrim(child));
  }
  const clonedAttrs = new Map<string, UsdAttribute>();
  for (const [k, attr] of branch.attributes.entries()) {
    clonedAttrs.set(k, cloneAttribute(attr));
  }
  const clonedRels = new Map<string, UsdRelationship>();
  for (const [k, rel] of branch.relationships.entries()) {
    clonedRels.set(k, cloneRelationship(rel));
  }
  return {
    name: branch.name,
    attributes: clonedAttrs,
    relationships: clonedRels,
    children: clonedChildren,
    ...(branch.apiSchemas ? { apiSchemas: [...branch.apiSchemas] } : {}),
  };
}

function clonePrim(prim: UsdPrim): UsdPrim {
  const attributes = new Map<string, UsdAttribute>();
  for (const [k, attr] of prim.attributes.entries()) {
    attributes.set(k, cloneAttribute(attr));
  }
  const relationships = new Map<string, UsdRelationship>();
  for (const [k, rel] of prim.relationships.entries()) {
    relationships.set(k, cloneRelationship(rel));
  }
  const children = new Map<string, UsdPrim>();
  for (const [k, child] of prim.children.entries()) {
    children.set(k, clonePrim(child));
  }
  let variantBlocks: Map<string, Map<string, UsdVariantBranch>> | undefined;
  if (prim.variantBlocks) {
    variantBlocks = new Map();
    for (const [setName, branches] of prim.variantBlocks.entries()) {
      const clonedBranches = new Map<string, UsdVariantBranch>();
      for (const [bName, b] of branches.entries()) {
        clonedBranches.set(bName, cloneVariantBranch(b));
      }
      variantBlocks.set(setName, clonedBranches);
    }
  }

  return {
    ...prim,
    apiSchemas: [...prim.apiSchemas],
    ...(prim.references ? { references: [...prim.references] } : {}),
    ...(prim.payload ? { payload: [...prim.payload] } : {}),
    ...(prim.inherits ? { inherits: [...prim.inherits] } : {}),
    ...(prim.specializes ? { specializes: [...prim.specializes] } : {}),
    ...(prim.variantSets ? { variantSets: [...prim.variantSets] } : {}),
    ...(prim.variantSelections ? { variantSelections: { ...prim.variantSelections } } : {}),
    ...(variantBlocks ? { variantBlocks } : {}),
    attributes,
    relationships,
    children,
  };
}

function rebaseTargetString(target: string, oldPrefix: string, newPrefix: string): string {
  if (!oldPrefix || oldPrefix === newPrefix) return target;
  if (target === oldPrefix) return newPrefix;
  if (target.startsWith(`${oldPrefix}/`)) return `${newPrefix}${target.slice(oldPrefix.length)}`;
  if (target.startsWith(`${oldPrefix}.`)) return `${newPrefix}${target.slice(oldPrefix.length)}`;
  return target;
}

function rebasePrimTree(prim: UsdPrim, oldPrefix: string, newPrefix: string, parentPath: string | null): void {
  const newPath = parentPath ? `${parentPath}/${prim.name}` : newPrefix;
  prim.path = newPath;
  prim.parentPath = parentPath;

  for (const rel of prim.relationships.values()) {
    rel.targets = rel.targets.map((t) => rebaseTargetString(t, oldPrefix, newPrefix));
  }

  for (const attr of prim.attributes.values()) {
    if (typeof attr.value === "string" && attr.value.startsWith("<") && attr.value.endsWith(">")) {
      const inner = attr.value.slice(1, -1);
      attr.value = `<${rebaseTargetString(inner, oldPrefix, newPrefix)}>`;
    }
  }

  if (prim.inherits) {
    prim.inherits = prim.inherits.map((p) => rebaseTargetString(p, oldPrefix, newPrefix));
  }
  if (prim.specializes) {
    prim.specializes = prim.specializes.map((p) => rebaseTargetString(p, oldPrefix, newPrefix));
  }

  for (const child of prim.children.values()) {
    rebasePrimTree(child, oldPrefix, newPrefix, newPath);
  }
}

function indexPrimTree(prim: UsdPrim, prims: Map<string, UsdPrim>, parentPath: string | null = prim.parentPath): void {
  prim.parentPath = parentPath;
  prim.path = parentPath ? `${parentPath}/${prim.name}` : `/${prim.name}`;
  prims.set(prim.path, prim);
  for (const child of prim.children.values()) {
    indexPrimTree(child, prims, prim.path);
  }
}

function rebuildStageIndex(rootPrims: UsdPrim[]): Map<string, UsdPrim> {
  const prims = new Map<string, UsdPrim>();
  for (const root of rootPrims) {
    indexPrimTree(root, prims, null);
  }
  return prims;
}

function shouldAdoptSourceTypeName(targetType: string, sourceType: string, target: UsdPrim): boolean {
  if (!sourceType) return false;
  if (!targetType) return true;
  if (
    targetType === "Xform" &&
    sourceType !== "Xform" &&
    target.children.size === 0 &&
    !target.attributes.has("points") &&
    !target.attributes.has("size") &&
    !target.attributes.has("radius")
  ) {
    return true;
  }
  return false;
}

/**
 * Merges opinions from `source` ON TOP of `target` (`source` is stronger than `target`).
 */
function mergeStrongerPrimOnto(
  target: UsdPrim,
  source: UsdPrim,
  prims: Map<string, UsdPrim>,
  options?: { allowOverChildrenCreation?: boolean },
): void {
  if (shouldAdoptSourceTypeName(target.typeName, source.typeName, target)) {
    target.typeName = source.typeName;
  } else if (source.typeName && source.specifier !== "over") {
    target.typeName = source.typeName;
  }
  if (source.kind) {
    target.kind = source.kind;
  }
  for (const s of source.apiSchemas) {
    if (!target.apiSchemas.includes(s)) target.apiSchemas.push(s);
  }
  if (source.variantSets) {
    target.variantSets = target.variantSets ?? [];
    for (const vs of source.variantSets) {
      if (!target.variantSets.includes(vs)) target.variantSets.push(vs);
    }
  }
  if (source.variantSelections) {
    target.variantSelections = { ...(target.variantSelections ?? {}), ...source.variantSelections };
  }
  if (source.variantBlocks) {
    target.variantBlocks = target.variantBlocks ?? new Map();
    for (const [setName, branches] of source.variantBlocks.entries()) {
      let existingSet = target.variantBlocks.get(setName);
      if (!existingSet) {
        existingSet = new Map();
        target.variantBlocks.set(setName, existingSet);
      }
      for (const [bName, branch] of branches.entries()) {
        existingSet.set(bName, cloneVariantBranch(branch));
      }
    }
  }

  for (const [k, attr] of source.attributes.entries()) {
    target.attributes.set(k, cloneAttribute(attr));
  }
  for (const [k, rel] of source.relationships.entries()) {
    target.relationships.set(k, cloneRelationship(rel));
  }

  for (const [childName, sourceChild] of source.children.entries()) {
    const existingChild = target.children.get(childName);
    if (existingChild) {
      mergeStrongerPrimOnto(existingChild, sourceChild, prims, options);
    } else if (sourceChild.specifier !== "over" || options?.allowOverChildrenCreation) {
      const cloned = clonePrim(sourceChild);
      target.children.set(childName, cloned);
      indexPrimTree(cloned, prims, target.path);
    }
  }
}

function mergeStageMetadata(target: UsdStageMetadata, stronger: UsdStageMetadata): void {
  if (stronger.defaultPrim !== undefined) target.defaultPrim = stronger.defaultPrim;
  if (stronger.metersPerUnit !== undefined) target.metersPerUnit = stronger.metersPerUnit;
  if (stronger.upAxis !== undefined) target.upAxis = stronger.upAxis;
  if (stronger.timeCodesPerSecond !== undefined) target.timeCodesPerSecond = stronger.timeCodesPerSecond;
  if (stronger.startTimeCode !== undefined) target.startTimeCode = stronger.startTimeCode;
  if (stronger.endTimeCode !== undefined) target.endTimeCode = stronger.endTimeCode;
  if (stronger.customLayerData) {
    target.customLayerData = { ...(target.customLayerData ?? {}), ...stronger.customLayerData };
  }
}

function parseArcTarget(raw: string): { assetPath?: string; targetPrimPath?: string } {
  const trimmed = raw.trim();
  const assetMatch = /^@([^@]*)@(?:<([^>]+)>)?$/.exec(trimmed);
  if (assetMatch) {
    const assetPath = assetMatch[1]?.trim();
    const targetPrimPath = assetMatch[2]?.trim();
    return {
      ...(assetPath ? { assetPath } : {}),
      ...(targetPrimPath ? { targetPrimPath } : {}),
    };
  }
  const pathMatch = /^<([^>]+)>$/.exec(trimmed);
  if (pathMatch) {
    const targetPrimPath = pathMatch[1]?.trim();
    return targetPrimPath ? { targetPrimPath } : {};
  }
  if (trimmed.startsWith("/")) {
    return { targetPrimPath: trimmed };
  }
  return trimmed ? { assetPath: trimmed } : {};
}

function mergeVariantBranch(target: UsdPrim, branch: UsdVariantBranch, prims: Map<string, UsdPrim>): void {
  if (branch.apiSchemas) {
    for (const s of branch.apiSchemas) {
      if (!target.apiSchemas.includes(s)) target.apiSchemas.push(s);
    }
  }
  for (const [k, attr] of branch.attributes.entries()) {
    target.attributes.set(k, cloneAttribute(attr));
  }
  for (const [k, rel] of branch.relationships.entries()) {
    target.relationships.set(k, cloneRelationship(rel));
  }
  for (const [k, child] of branch.children.entries()) {
    const existing = target.children.get(k);
    if (existing && child.specifier === "over") {
      mergeStrongerPrimOnto(existing, child, prims);
    } else if (existing) {
      mergeStrongerPrimOnto(existing, child, prims);
    } else {
      const clonedChild = clonePrim(child);
      target.children.set(k, clonedChild);
      indexPrimTree(clonedChild, prims, target.path);
    }
  }
}

function applyVariantSelections(prim: UsdPrim, prims: Map<string, UsdPrim>): void {
  if (prim.variantBlocks && prim.variantBlocks.size > 0) {
    for (const [setName, branches] of prim.variantBlocks.entries()) {
      const explicitSel = prim.variantSelections?.[setName];
      const chosenName =
        explicitSel && branches.has(explicitSel)
          ? explicitSel
          : branches.has("default")
            ? "default"
            : branches.keys().next().value;
      if (chosenName) {
        const branch = branches.get(chosenName);
        if (branch) {
          mergeVariantBranch(prim, branch, prims);
        }
      }
    }
  }
  for (const child of prim.children.values()) {
    applyVariantSelections(child, prims);
  }
}

function mergeVariantSelectionsOnly(target: UsdPrim, overPrim: UsdPrim, prims: Map<string, UsdPrim>): void {
  if (overPrim.variantSelections) {
    target.variantSelections = { ...(target.variantSelections ?? {}), ...overPrim.variantSelections };
  }
  for (const childOver of overPrim.children.values()) {
    const childTarget = target.children.get(childOver.name) ?? prims.get(childOver.path);
    if (childTarget) {
      mergeVariantSelectionsOnly(childTarget, childOver, prims);
    }
  }
}

function mergeOverIntoTarget(target: UsdPrim, overPrim: UsdPrim, prims: Map<string, UsdPrim>): void {
  if (overPrim.typeName && overPrim.typeName.length > 0) {
    target.typeName = overPrim.typeName;
  }
  if (overPrim.kind) {
    target.kind = overPrim.kind;
  }
  for (const s of overPrim.apiSchemas) {
    if (!target.apiSchemas.includes(s)) target.apiSchemas.push(s);
  }
  for (const [k, attr] of overPrim.attributes.entries()) {
    target.attributes.set(k, cloneAttribute(attr));
  }
  for (const [k, rel] of overPrim.relationships.entries()) {
    target.relationships.set(k, cloneRelationship(rel));
  }
  for (const [childName, childOver] of overPrim.children.entries()) {
    const existing = target.children.get(childName);
    if (existing) {
      mergeOverIntoTarget(existing, childOver, prims);
    } else if (childOver.specifier !== "over") {
      const cloned = clonePrim(childOver);
      target.children.set(childName, cloned);
      indexPrimTree(cloned, prims, target.path);
    }
  }
}

function resolveStageInternal(
  stage: UsdStage,
  resolveAsset: UsdAssetResolver | undefined,
  visitedAssets: Set<string>,
): UsdStage {
  // 1. Resolve subLayers stack (weakest -> strongest: subLayers[N-1] .. subLayers[0] -> root stage)
  const subLayerStack: UsdStage[] = [];
  if (stage.metadata.subLayers && stage.metadata.subLayers.length > 0 && resolveAsset) {
    for (let i = stage.metadata.subLayers.length - 1; i >= 0; i--) {
      const rawSub = stage.metadata.subLayers[i]!;
      const hit = lookupAsset(rawSub, resolveAsset);
      if (!hit || visitedAssets.has(hit.key)) continue;
      const nextVisited = new Set(visitedAssets);
      nextVisited.add(hit.key);
      try {
        const subParsed = parseUsd(hit.content);
        subLayerStack.push(resolveStageInternal(subParsed, resolveAsset, nextVisited));
      } catch {
        // Ignore unparseable sublayer gracefully
      }
    }
  }

  const composedMetadata: UsdStageMetadata = {};
  const rootPrims: UsdPrim[] = [];
  let prims = new Map<string, UsdPrim>();
  const allOverrides: UsdPrim[] = [];

  const applyLayer = (layer: UsdStage): void => {
    mergeStageMetadata(composedMetadata, layer.metadata);
    for (const root of layer.rootPrims) {
      if (root.specifier === "over") {
        const existing = prims.get(root.path);
        if (existing && existing.specifier !== "over") {
          mergeOverIntoTarget(existing, root, prims);
        } else if (!existing) {
          // Keep as an unresolved over prim in rootPrims/overrides in case a target appears later
          const clonedOver = clonePrim(root);
          rootPrims.push(clonedOver);
          indexPrimTree(clonedOver, prims, null);
        }
        allOverrides.push(clonePrim(root));
        continue;
      }

      const existingIdx = rootPrims.findIndex((p) => p.path === root.path);
      if (existingIdx >= 0) {
        const existing = rootPrims[existingIdx]!;
        if (existing.specifier === "over") {
          const replacement = clonePrim(root);
          mergeOverIntoTarget(replacement, existing, prims);
          rootPrims[existingIdx] = replacement;
          indexPrimTree(replacement, prims, null);
        } else {
          mergeStrongerPrimOnto(existing, root, prims);
        }
      } else {
        const cloned = clonePrim(root);
        rootPrims.push(cloned);
        indexPrimTree(cloned, prims, null);
      }
    }

    if (layer.overrides) {
      for (const ov of layer.overrides) {
        allOverrides.push(clonePrim(ov));
      }
    }
  };

  for (const sub of subLayerStack) {
    applyLayer(sub);
  }
  applyLayer(stage);

  // Preserve subLayers list from input stage on metadata for inspection
  if (stage.metadata.subLayers) {
    composedMetadata.subLayers = [...stage.metadata.subLayers];
  }

  // 2. Apply early `over` overrides targeting `class` prims so inherits/specializes see them
  for (const ov of allOverrides) {
    const target = prims.get(ov.path);
    if (target && target.specifier === "class") {
      mergeOverIntoTarget(target, ov, prims);
    }
  }

  // 3. Resolve LIVRPS prim arcs: S -> P -> R -> I -> L
  const resolvedPrims = new Set<string>();
  const resolvingPrims = new Set<string>();

  const loadArcTarget = (rawRef: string, targetMountPath: string): UsdPrim | null => {
    const { assetPath, targetPrimPath } = parseArcTarget(rawRef);
    if (assetPath) {
      const hit = lookupAsset(assetPath, resolveAsset);
      if (!hit || visitedAssets.has(hit.key)) return null;
      const nextVisited = new Set(visitedAssets);
      nextVisited.add(hit.key);
      try {
        const extRaw = parseUsd(hit.content);
        const extStage = resolveStageInternal(extRaw, resolveAsset, nextVisited);
        let sourcePrim: UsdPrim | undefined;
        if (targetPrimPath) {
          sourcePrim = extStage.prims.get(targetPrimPath);
        } else if (extStage.metadata.defaultPrim) {
          sourcePrim = extStage.prims.get(`/${extStage.metadata.defaultPrim}`);
        }
        if (!sourcePrim) {
          sourcePrim = extStage.rootPrims.find((p) => p.specifier !== "over" && p.specifier !== "class");
        }
        if (!sourcePrim) return null;
        const cloned = clonePrim(sourcePrim);
        rebasePrimTree(cloned, sourcePrim.path, targetMountPath, null);
        return cloned;
      } catch {
        return null;
      }
    }

    if (targetPrimPath) {
      const localTarget = prims.get(targetPrimPath);
      if (!localTarget) return null;
      resolvePrimArcs(localTarget);
      const cloned = clonePrim(localTarget);
      rebasePrimTree(cloned, localTarget.path, targetMountPath, null);
      return cloned;
    }

    return null;
  };

  function resolvePrimArcs(prim: UsdPrim): void {
    if (resolvedPrims.has(prim.path) || resolvingPrims.has(prim.path)) return;
    resolvingPrims.add(prim.path);

    const hasArcs =
      (prim.specializes && prim.specializes.length > 0) ||
      (prim.payload && prim.payload.length > 0) ||
      (prim.references && prim.references.length > 0) ||
      (prim.inherits && prim.inherits.length > 0);

    if (hasArcs) {
      const localSnapshot = clonePrim(prim);
      const accumulated: UsdPrim = {
        specifier: localSnapshot.specifier,
        typeName: "",
        name: localSnapshot.name,
        path: localSnapshot.path,
        apiSchemas: [],
        attributes: new Map(),
        relationships: new Map(),
        children: new Map(),
        parentPath: localSnapshot.parentPath,
      };

      // Weakest -> Strongest: Specializes (S), Payload (P), References (R), Inherits (I), Local (L)
      const applyArcList = (arcs: string[] | undefined): void => {
        if (!arcs || arcs.length === 0) return;
        // Within a listOp, earlier elements are stronger than later elements
        for (let i = arcs.length - 1; i >= 0; i--) {
          const arcSource = loadArcTarget(arcs[i]!, localSnapshot.path);
          if (arcSource) {
            mergeStrongerPrimOnto(accumulated, arcSource, prims);
          }
        }
      };

      applyArcList(localSnapshot.specializes);
      applyArcList(localSnapshot.payload);
      applyArcList(localSnapshot.references);
      applyArcList(localSnapshot.inherits);

      // Apply local opinions on top (strongest among L > I > R > P > S)
      const adoptedType = shouldAdoptSourceTypeName(localSnapshot.typeName, accumulated.typeName, localSnapshot)
        ? accumulated.typeName
        : localSnapshot.typeName;
      mergeStrongerPrimOnto(accumulated, localSnapshot, prims, { allowOverChildrenCreation: true });
      accumulated.typeName = adoptedType;

      prim.typeName = accumulated.typeName;
      prim.kind = accumulated.kind;
      prim.apiSchemas = accumulated.apiSchemas;
      prim.attributes = accumulated.attributes;
      prim.relationships = accumulated.relationships;
      prim.children = accumulated.children;
      prim.variantSets = accumulated.variantSets;
      prim.variantSelections = accumulated.variantSelections;
      prim.variantBlocks = accumulated.variantBlocks;
      indexPrimTree(prim, prims, prim.parentPath);
    }

    for (const child of prim.children.values()) {
      resolvePrimArcs(child);
    }

    resolvingPrims.delete(prim.path);
    resolvedPrims.add(prim.path);
  }

  for (const root of rootPrims) {
    resolvePrimArcs(root);
  }

  // 4. Propagate variantSelection overrides from `over` prims before resolving variantSets
  for (const overPrim of allOverrides) {
    const target = prims.get(overPrim.path);
    if (target && target.specifier !== "over") {
      mergeVariantSelectionsOnly(target, overPrim, prims);
    }
  }

  // 5. Expand VariantSets (V)
  for (const root of rootPrims) {
    applyVariantSelections(root, prims);
  }
  // Resolve arcs on any children introduced by variant branches
  for (const root of rootPrims) {
    for (const child of root.children.values()) {
      resolvePrimArcs(child);
    }
  }

  // 6. Apply all in-stage `over` overrides (L override pass)
  for (const overPrim of allOverrides) {
    const target = prims.get(overPrim.path);
    if (target && target.specifier !== "over") {
      mergeOverIntoTarget(target, overPrim, prims);
    }
  }

  prims = rebuildStageIndex(rootPrims);

  return {
    metadata: composedMetadata,
    prims,
    rootPrims,
    ...(allOverrides.length > 0 ? { overrides: allOverrides } : {}),
  };
}

/**
 * Resolves OpenUSD LIVRPS composition (`subLayers`, `inherits`, `variantSets`, `references`,
 * `payload`, `specializes`, and in-stage `over` overrides) without mutating the input `stage`.
 */
export function resolveUsdComposition(stage: UsdStage, resolveAsset?: UsdAssetResolver): UsdStage {
  return resolveStageInternal(stage, resolveAsset, new Set<string>());
}
