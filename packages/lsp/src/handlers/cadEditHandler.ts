// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LspContext } from "../lsp-context.js";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import { dispatchLanguageRequest } from "./languageProtocolRouter.js";

export interface ApplyCadEditSourceMetadata {
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  primitiveStartOffset?: number | undefined;
  primitiveEndOffset?: number | undefined;
  parameterName?: string | undefined;
  transformMethod?: string | undefined;
  translateRange?: { startOffset: number; endOffset: number } | undefined;
  rotateRange?: { startOffset: number; endOffset: number } | undefined;
  scaleRange?: { startOffset: number; endOffset: number } | undefined;
  dimensions?: [number, number, number] | undefined;
  dimensionParams?: [string | undefined, string | undefined, string | undefined] | undefined;
  position?: [number, number, number] | undefined;
  rotation?: [number, number, number] | undefined;
  scale?: [number, number, number] | undefined;
  primitiveType?: string | undefined;
  refdes?: string | undefined;
  boardScale?: number | undefined;
  linkName?: string | undefined;
  visualIndex?: number | undefined;
}

export interface ApplyCadEditParams {
  uri: string;
  documentText?: string | undefined;
  languageId?: string | undefined;
  kind:
    | "gizmo"
    | "dimension"
    | "face_tag"
    | "assembly_joint"
    | "push_pull"
    | "fillet_edge"
    | "chamfer_edge"
    | "shell_face"
    | "delete_face"
    | "commit_sketch"
    | "linear_pattern"
    | "circular_pattern"
    | "toggle_suppress_feature"
    | "promote_step_to_msx"
    | "hole"
    | "mirror"
    | "draft"
    | "mate"
    | "base_flange"
    | "edge_flange"
    | "edit_feature"
    | "update_parameter";
  payload: Record<string, unknown>;
}

export interface ApplyCadEditResult {
  applied: boolean;
  updatedSource?: string | undefined;
  replacedRange?: { startOffset: number; endOffset: number } | undefined;
  newText?: string | undefined;
  suggestedFilename?: string | undefined;
  locked?: boolean | undefined;
  lockReason?: string | undefined;
  error?: string | undefined;
}

interface CadEditPayload {
  sourceMetadata?: ApplyCadEditSourceMetadata | undefined;
  mode?: "translate" | "rotate" | "scale" | undefined;
  delta?: [number, number, number] | undefined;
  newPosition?: [number, number, number] | undefined;
  newRotation?: [number, number, number] | undefined;
  newScale?: [number, number, number] | undefined;
  dimensionIndex?: number | string | undefined;
  newValue?: number | string | undefined;
  primitiveType?: string | undefined;
  portName?: string | undefined;
  portType?: string | undefined;
  normal?: [number, number, number] | undefined;
  centroid?: [number, number, number] | undefined;
  componentName?: string | undefined;
  worldPos?: [number, number, number] | undefined;
  faceId?: string | undefined;
  edgeIds?: string[] | undefined;
  distance?: number | undefined;
  radius?: number | undefined;
  thickness?: number | undefined;
  isDelta?: boolean | undefined;
  operation?: "extrude" | "cut" | "revolve" | "sketch_only" | undefined;
  depth?: number | undefined;
  angle?: number | undefined;
  plane?:
    | {
        kind?: "datum" | "face" | undefined;
        datum?: "XY" | "XZ" | "YZ" | undefined;
        faceId?: string | undefined;
      }
    | undefined;
  profiles?:
    | ReadonlyArray<{
        points: ReadonlyArray<readonly [number, number]>;
        isHole?: boolean | undefined;
      }>
    | undefined;
  sketch?:
    | {
        constraints?: ReadonlyArray<unknown> | undefined;
      }
    | undefined;
  featureId?: string | undefined;
  pattern?:
    | {
        kind: "linear" | "circular";
        axis: [number, number, number];
        spacing?: number | undefined;
        totalAngleDeg?: number | undefined;
        count: number;
      }
    | undefined;
  diameter?: number | undefined;
  holeKind?: string | undefined;
  mirrorPlane?: string | undefined;
  angleDeg?: number | undefined;
  mateKind?: string | undefined;
  partnerComponent?: string | undefined;
  partnerFaceId?: string | undefined;
  side?: string | undefined;
  length?: number | undefined;
  bendRadius?: number | undefined;
  parameterName?: string | undefined;
  updatedArgs?: Record<string, unknown> | undefined;
}

/**
 * Applies a 3D CAD direct-manipulation edit (gizmo transform, parametric dimension drag,
 * face/port tag, or assembly joint) back into the active source document using CST-backed patchers.
 */
export async function handleApplyCadEdit(context: LspContext, params: ApplyCadEditParams): Promise<ApplyCadEditResult> {
  if (!params || !params.uri || !params.payload) {
    return { applied: false, error: "Invalid CAD edit request." };
  }

  const doc = context.documents?.get?.(params.uri);
  const source = params.documentText ?? doc?.getText() ?? "";
  if (!source) {
    return { applied: false, error: "Empty document source." };
  }

  // ── 0. Language plugin custom handler override ──
  const registeredHandler = globalLanguageRegistry.getHandlerForUri(params.uri, "modelscript/applyCadEdit");
  if (registeredHandler) {
    try {
      const pluginRes = await dispatchLanguageRequest<ApplyCadEditResult | undefined>(
        context,
        "modelscript/applyCadEdit",
        params.uri,
        params,
      );
      if (pluginRes && typeof pluginRes.applied === "boolean") {
        return pluginRes;
      }
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const lowerUri = params.uri.split(/[?#]/)[0]?.toLowerCase() ?? "";
  const langId = (params.languageId ?? doc?.languageId ?? "").toLowerCase();
  const isScad = langId === "scad" || lowerUri.endsWith(".scad");
  const isModelScript = langId === "modelscript" || lowerUri.endsWith(".msx") || lowerUri.endsWith(".modelscript");
  const isModelica = langId === "modelica" || lowerUri.endsWith(".mo");
  const isStep = langId === "step" || lowerUri.endsWith(".step") || lowerUri.endsWith(".stp");
  const isUrdf = langId === "urdf" || lowerUri.endsWith(".urdf");
  const isKicadPcb =
    lowerUri.endsWith(".kicad_pcb") || (langId === "kicad" && source.trimStart().startsWith("(kicad_pcb"));

  const payload = params.payload as CadEditPayload;
  const sourceMetadata = payload.sourceMetadata;

  // ── 1. OpenSCAD (.scad) CST-backed writeback via ScadPatcher ──
  if (isScad) {
    try {
      await context.parserService?.ensureLanguageParserLoaded?.("scad");
      const { getScadParser, ScadPatcher } = await import("@modelscript/scad");
      const parser = context.parserService?.getParser?.("scad") ?? (await getScadParser());
      const tree = parser?.parse(source);
      if (!tree?.rootNode) {
        return { applied: false, error: "Failed to parse OpenSCAD CST." };
      }

      try {
        const scadRoot = tree.rootNode as Parameters<typeof ScadPatcher.patchVariable>[1];
        if (params.kind === "gizmo") {
          const mode: "translate" | "rotate" | "scale" = payload.mode ?? "translate";
          const newPosition: [number, number, number] = payload.newPosition ?? [0, 0, 0];
          const newRotation: [number, number, number] | undefined = payload.newRotation;
          const newScale: [number, number, number] | undefined = payload.newScale;

          let patchRes:
            | ReturnType<typeof ScadPatcher.patchVariable>
            | ReturnType<typeof ScadPatcher.patchOrInsertTransform>
            | null = null;
          if (mode === "scale") {
            const scaleFactors = newScale ?? [1, 1, 1];
            const dimParams = sourceMetadata?.dimensionParams;
            const dims = sourceMetadata?.dimensions;
            if (dimParams && dims) {
              for (let axis = 0; axis < 3; axis++) {
                const paramName = dimParams[axis];
                const baseDim = dims[axis];
                if (paramName && baseDim !== undefined && Math.abs(scaleFactors[axis]! - 1) > 1e-3) {
                  const newDimVal = Number((baseDim * scaleFactors[axis]!).toFixed(4));
                  patchRes = ScadPatcher.patchVariable(source, scadRoot, paramName, newDimVal);
                  if (patchRes) break;
                }
              }
            }
            if (!patchRes) {
              const baseScale = sourceMetadata?.scale ?? [1, 1, 1];
              const targetScale: [number, number, number] = [
                Number((baseScale[0] * scaleFactors[0]).toFixed(4)),
                Number((baseScale[1] * scaleFactors[1]).toFixed(4)),
                Number((baseScale[2] * scaleFactors[2]).toFixed(4)),
              ];
              patchRes = ScadPatcher.patchOrInsertTransform(
                source,
                scadRoot,
                "scale",
                targetScale,
                sourceMetadata as Parameters<typeof ScadPatcher.patchOrInsertTransform>[4],
              );
            }
          } else if (mode === "rotate") {
            patchRes = ScadPatcher.patchOrInsertTransform(
              source,
              scadRoot,
              "rotate",
              newRotation ?? [0, 0, 0],
              sourceMetadata as Parameters<typeof ScadPatcher.patchOrInsertTransform>[4],
            );
          } else {
            // translate
            if (
              sourceMetadata?.translateRange ||
              sourceMetadata?.primitiveStartOffset !== undefined ||
              sourceMetadata?.transformMethod === "translate"
            ) {
              patchRes = ScadPatcher.patchOrInsertTransform(
                source,
                scadRoot,
                "translate",
                newPosition,
                sourceMetadata as Parameters<typeof ScadPatcher.patchOrInsertTransform>[4],
              );
            } else if (sourceMetadata?.parameterName) {
              patchRes = ScadPatcher.patchVariable(source, scadRoot, sourceMetadata.parameterName, newPosition[0]);
            } else {
              patchRes = ScadPatcher.patchOrInsertTransform(
                source,
                scadRoot,
                "translate",
                newPosition,
                sourceMetadata as Parameters<typeof ScadPatcher.patchOrInsertTransform>[4],
              );
            }
          }

          if (patchRes?.locked) {
            return {
              applied: false,
              locked: true,
              lockReason: patchRes.lockReason ?? "Transform expression is locked (multi-variable or non-affine).",
            };
          }
          if (patchRes?.replacedRange) {
            const { startOffset, endOffset } = patchRes.replacedRange;
            const newText = String(patchRes.newValue);
            return {
              applied: true,
              replacedRange: { startOffset, endOffset },
              newText,
              updatedSource: source.slice(0, startOffset) + newText + source.slice(endOffset),
            };
          }
          return { applied: false };
        }

        if (params.kind === "dimension") {
          const dimensionIndex = Number(payload.dimensionIndex ?? 0);
          const newValue = Number(payload.newValue);
          const primitiveType = payload.primitiveType ?? sourceMetadata?.primitiveType;
          const targetRange =
            sourceMetadata?.primitiveStartOffset !== undefined && sourceMetadata?.primitiveEndOffset !== undefined
              ? { startOffset: sourceMetadata.primitiveStartOffset, endOffset: sourceMetadata.primitiveEndOffset }
              : undefined;
          const paramName = sourceMetadata?.dimensionParams?.[dimensionIndex] ?? sourceMetadata?.parameterName;

          const patchRes = ScadPatcher.patchPrimitiveDimension(
            source,
            scadRoot,
            dimensionIndex,
            newValue,
            targetRange,
            paramName,
            primitiveType,
          );
          if (patchRes?.locked) {
            return {
              applied: false,
              locked: true,
              lockReason:
                patchRes.lockReason ?? "Dimension expression is locked (multi-variable or non-affine). Edit in source.",
            };
          }
          if (patchRes?.replacedRange) {
            const { startOffset, endOffset } = patchRes.replacedRange;
            const newText = String(patchRes.newValue);
            return {
              applied: true,
              replacedRange: { startOffset, endOffset },
              newText,
              updatedSource: source.slice(0, startOffset) + newText + source.slice(endOffset),
            };
          }
          return { applied: false };
        }

        if (params.kind === "face_tag") {
          const startOffset = sourceMetadata?.primitiveStartOffset ?? sourceMetadata?.startOffset;
          const endOffset = sourceMetadata?.primitiveEndOffset ?? sourceMetadata?.endOffset;
          if (startOffset !== undefined && endOffset !== undefined && endOffset > startOffset) {
            const patchRes = ScadPatcher.wrapSolidWithTagPort(
              source,
              { startOffset, endOffset },
              String(payload.portName ?? "port_1"),
              String(payload.portType ?? "fixed_support"),
              payload.normal,
            );
            if (patchRes?.replacedRange) {
              const rs = patchRes.replacedRange.startOffset;
              const re = patchRes.replacedRange.endOffset;
              const newText = String(patchRes.newValue);
              return {
                applied: true,
                replacedRange: { startOffset: rs, endOffset: re },
                newText,
                updatedSource: source.slice(0, rs) + newText + source.slice(re),
              };
            }
          }
          return { applied: false };
        }

        if (params.kind === "push_pull") {
          const n = payload.normal ?? [0, 0, 1];
          const abs = [Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])] as const;
          const axis = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0 : abs[1] >= abs[2] ? 1 : 2;
          const delta = Number(payload.distance ?? 0);
          const baseDim = sourceMetadata?.dimensions?.[axis] ?? 10;
          const nextDim = payload.isDelta === false ? delta : Number((baseDim + delta).toFixed(4));
          const targetRange =
            sourceMetadata?.primitiveStartOffset !== undefined && sourceMetadata?.primitiveEndOffset !== undefined
              ? { startOffset: sourceMetadata.primitiveStartOffset, endOffset: sourceMetadata.primitiveEndOffset }
              : undefined;
          const paramName = sourceMetadata?.dimensionParams?.[axis] ?? sourceMetadata?.parameterName;
          const patchRes = ScadPatcher.patchPrimitiveDimension(
            source,
            scadRoot,
            axis,
            nextDim,
            targetRange,
            paramName,
            payload.primitiveType ?? sourceMetadata?.primitiveType,
          );
          if (patchRes?.locked) {
            return {
              applied: false,
              locked: true,
              lockReason: patchRes.lockReason ?? "Dimension expression is locked.",
            };
          }
          if (patchRes?.replacedRange) {
            const { startOffset, endOffset } = patchRes.replacedRange;
            const newText = String(patchRes.newValue);
            return {
              applied: true,
              replacedRange: { startOffset, endOffset },
              newText,
              updatedSource: source.slice(0, startOffset) + newText + source.slice(endOffset),
            };
          }
          return { applied: false };
        }

        if (params.kind === "fillet_edge" || params.kind === "chamfer_edge") {
          const startOffset = sourceMetadata?.primitiveStartOffset ?? sourceMetadata?.startOffset;
          const endOffset = sourceMetadata?.primitiveEndOffset ?? sourceMetadata?.endOffset;
          if (startOffset !== undefined && endOffset !== undefined && endOffset > startOffset) {
            const inner = source.slice(startOffset, endOffset);
            const wrapped =
              params.kind === "fillet_edge"
                ? `fillet(r = ${Number((payload.radius ?? 2).toFixed(4))}) ${inner}`
                : `chamfer(d = ${Number((payload.distance ?? 1.5).toFixed(4))}) ${inner}`;
            return {
              applied: true,
              replacedRange: { startOffset, endOffset },
              newText: wrapped,
              updatedSource: source.slice(0, startOffset) + wrapped + source.slice(endOffset),
            };
          }
          return { applied: false };
        }

        if (params.kind === "commit_sketch") {
          const primaryLoop = payload.profiles?.find((p) => !p.isHole) ?? payload.profiles?.[0];
          const ptsStr = primaryLoop
            ? `[${primaryLoop.points.map(([x, y]) => `[${Number(x.toFixed(4))}, ${Number(y.toFixed(4))}]`).join(", ")}]`
            : "[]";
          const op = payload.operation ?? "extrude";
          const snippet =
            op === "revolve"
              ? `rotate_extrude(angle = ${Number((payload.angle ?? 360).toFixed(4))}) polygon(points = ${ptsStr});\n`
              : `linear_extrude(height = ${Number((payload.depth ?? 10).toFixed(4))}) polygon(points = ${ptsStr});\n`;
          const prefix = source.length > 0 && !source.endsWith("\n") ? "\n" : "";
          const insertAt = source.length;
          return {
            applied: true,
            replacedRange: { startOffset: insertAt, endOffset: insertAt },
            newText: `${prefix}${snippet}`,
            updatedSource: `${source}${prefix}${snippet}`,
          };
        }
      } finally {
        (tree as { delete?: () => void }).delete?.();
      }
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 1b. ModelScript (.msx / .modelscript) Direct B-Rep CST Writeback ──
  if (
    isModelScript &&
    (params.kind === "push_pull" ||
      params.kind === "fillet_edge" ||
      params.kind === "chamfer_edge" ||
      params.kind === "shell_face" ||
      params.kind === "delete_face" ||
      params.kind === "commit_sketch" ||
      params.kind === "linear_pattern" ||
      params.kind === "circular_pattern" ||
      params.kind === "toggle_suppress_feature" ||
      params.kind === "hole" ||
      params.kind === "mirror" ||
      params.kind === "draft" ||
      params.kind === "mate" ||
      params.kind === "base_flange" ||
      params.kind === "edge_flange" ||
      params.kind === "edit_feature" ||
      params.kind === "update_parameter")
  ) {
    try {
      await context.parserService?.ensureLanguageParserLoaded?.("modelscript");
      const { ModelScriptCadPatcher, ModelScriptCompiler } = await import("@modelscript/modelscript");
      const { invertAffineExpression } = await import("@modelscript/cad");
      const parser = context.parserService?.getParser?.("modelscript");
      let tree: { rootNode?: unknown; delete?: () => void } | null | undefined = parser?.parse(source);
      if (!tree?.rootNode) {
        const compiler = new ModelScriptCompiler();
        await compiler.init();
        tree = compiler.parse(source);
      }
      if (!tree?.rootNode) {
        return { applied: false, error: "Failed to parse ModelScript CST." };
      }
      try {
        const res = ModelScriptCadPatcher.applyDirectEdit(
          source,
          tree.rootNode as Parameters<typeof ModelScriptCadPatcher.applyDirectEdit>[1],
          {
            kind: params.kind,
            componentName: payload.componentName,
            faceId: payload.faceId,
            edgeIds: payload.edgeIds,
            distance: payload.distance,
            radius: payload.radius,
            thickness: payload.thickness,
            normal: payload.normal,
            centroid: payload.centroid,
            diameter: typeof payload.diameter === "number" ? payload.diameter : undefined,
            depth: payload.depth,
            holeKind:
              typeof payload.holeKind === "string"
                ? (payload.holeKind as "simple" | "counterbore" | "countersink" | "tapped")
                : undefined,
            mirrorPlane:
              typeof payload.mirrorPlane === "string" ? (payload.mirrorPlane as "XY" | "XZ" | "YZ") : undefined,
            angleDeg: typeof payload.angleDeg === "number" ? payload.angleDeg : undefined,
            mateKind: typeof payload.mateKind === "string" ? payload.mateKind : undefined,
            partnerComponent: typeof payload.partnerComponent === "string" ? payload.partnerComponent : undefined,
            partnerFaceId: typeof payload.partnerFaceId === "string" ? payload.partnerFaceId : undefined,
            side: typeof payload.side === "string" ? (payload.side as "north" | "south" | "east" | "west") : undefined,
            length: typeof payload.length === "number" ? payload.length : undefined,
            bendRadius: typeof payload.bendRadius === "number" ? payload.bendRadius : undefined,
            parameterName: typeof payload.parameterName === "string" ? payload.parameterName : undefined,
            parameterValue:
              typeof payload.newValue === "number" ||
              typeof payload.newValue === "boolean" ||
              typeof payload.newValue === "string"
                ? payload.newValue
                : undefined,
            updatedArgs:
              payload.updatedArgs && typeof payload.updatedArgs === "object"
                ? (payload.updatedArgs as Record<string, number | boolean | string | readonly number[]>)
                : undefined,
            isDelta: payload.isDelta,
            featureId: payload.featureId,
            ...(payload.pattern ? { pattern: payload.pattern } : {}),
            ...(params.kind === "commit_sketch"
              ? {
                  sketch: {
                    planeKind: payload.plane?.kind === "face" ? "face" : "datum",
                    datum: payload.plane?.datum,
                    faceId: payload.plane?.faceId,
                    profiles: payload.profiles ?? [],
                    operation: payload.operation ?? "extrude",
                    depth: payload.depth,
                    angle: payload.angle,
                    constraintCount: payload.sketch?.constraints?.length ?? 0,
                  },
                }
              : {}),
          },
          invertAffineExpression,
        );
        return {
          applied: res.applied,
          updatedSource: res.updatedSource,
          replacedRange: res.replacedRange,
          newText: res.newText,
          locked: res.locked,
          lockReason: res.lockReason,
          error: res.error,
        };
      } finally {
        (tree as { delete?: () => void }).delete?.();
      }
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 1c. STEP (.step / .stp) Dual-Mode Direct Edit & Parametric Promotion ──
  if (isStep) {
    try {
      const { applyDirectStepEdit, generateParametricMsxOverlay } = await import("@modelscript/cad");
      if (params.kind === "promote_step_to_msx" || params.kind === "commit_sketch") {
        const overlay = generateParametricMsxOverlay(params.uri);
        return {
          applied: true,
          updatedSource: overlay.msxSource,
          newText: overlay.msxSource,
          suggestedFilename: overlay.suggestedFilename,
          replacedRange: { startOffset: 0, endOffset: source.length },
        };
      }
      if (
        params.kind === "push_pull" ||
        params.kind === "fillet_edge" ||
        params.kind === "chamfer_edge" ||
        params.kind === "shell_face" ||
        params.kind === "delete_face"
      ) {
        const res = applyDirectStepEdit(source, {
          kind: params.kind,
          componentName: payload.componentName,
          faceId: payload.faceId,
          edgeIds: payload.edgeIds,
          distance: payload.distance,
          radius: payload.radius,
          thickness: payload.thickness,
          normal: payload.normal,
          centroid: payload.centroid,
        });
        if (!res.applied) {
          return { applied: false, error: res.warnings[0] ?? res.summary };
        }
        return {
          applied: true,
          updatedSource: res.updatedStep,
          newText: res.updatedStep,
          replacedRange: { startOffset: 0, endOffset: source.length },
        };
      }
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 2. Modelica (.mo) CST-backed writeback via @modelscript/cad ──
  if (isModelica) {
    try {
      const cachedTree = context.documentManager?.documentTrees?.get(params.uri)?.tree;
      const rootCst = cachedTree && "edit" in cachedTree ? cachedTree.rootNode : undefined;
      const { patchModelicaMultiBodyTransform, patchModelicaCadPortAnnotation, patchModelicaAssemblyJoint } =
        await import("@modelscript/cad");

      if (params.kind === "gizmo") {
        const mode: "translate" | "rotate" | "scale" = payload.mode ?? "translate";
        const patch = patchModelicaMultiBodyTransform(
          source,
          String(payload.componentName ?? ""),
          {
            mode,
            position: payload.newPosition,
            delta: payload.delta,
            rotation: payload.newRotation,
            deltaRotation: mode === "rotate" ? payload.delta : undefined,
            scale: payload.newScale,
          },
          { rootCst },
        );
        if (patch.locked) {
          return {
            applied: false,
            locked: true,
            lockReason: patch.lockReason ?? "Modelica component transform is locked.",
          };
        }
        if (patch.updatedSource !== source) {
          return {
            applied: true,
            updatedSource: patch.updatedSource,
            ...(patch.replacedRange
              ? {
                  replacedRange: { startOffset: patch.replacedRange.start, endOffset: patch.replacedRange.end },
                  newText: patch.newText,
                }
              : {}),
          };
        }
        return { applied: false };
      }

      if (params.kind === "face_tag") {
        const patch = patchModelicaCadPortAnnotation(
          source,
          String(payload.componentName ?? ""),
          {
            feature: String(payload.portName ?? "port_1"),
            offsetPosition: payload.worldPos,
          },
          { rootCst },
        );
        if (patch.updatedSource !== source) {
          return {
            applied: true,
            updatedSource: patch.updatedSource,
            ...(patch.replacedRange
              ? {
                  replacedRange: { startOffset: patch.replacedRange.start, endOffset: patch.replacedRange.end },
                  newText: patch.newText,
                }
              : {}),
          };
        }
        return { applied: false };
      }

      if (params.kind === "assembly_joint") {
        const patch = patchModelicaAssemblyJoint(source, payload as Parameters<typeof patchModelicaAssemblyJoint>[1], {
          rootCst,
        });
        if (patch.updatedSource !== source) {
          return {
            applied: true,
            updatedSource: patch.updatedSource,
            ...(patch.replacedRange
              ? {
                  replacedRange: { startOffset: patch.replacedRange.start, endOffset: patch.replacedRange.end },
                  newText: patch.newText,
                }
              : {}),
          };
        }
        return { applied: false };
      }
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 3. URDF (.urdf) CST-backed writeback via @modelscript/urdf ──
  if (isUrdf && params.kind === "gizmo") {
    try {
      const { patchUrdfOriginTransform } = await import("@modelscript/urdf");
      const mode: "translate" | "rotate" | "scale" = payload.mode ?? "translate";
      const patch = patchUrdfOriginTransform(source, String(payload.componentName ?? ""), {
        mode,
        delta: payload.delta,
        newPosition: payload.newPosition,
        newRotation: payload.newRotation,
        linkName: sourceMetadata?.linkName,
        visualIndex: sourceMetadata?.visualIndex,
      });
      if (patch.locked) {
        return {
          applied: false,
          locked: true,
          lockReason: patch.lockReason ?? "URDF transform is locked.",
        };
      }
      if (patch.applied) {
        return {
          applied: true,
          updatedSource: patch.updatedSource,
          ...(patch.replacedRange ? { replacedRange: patch.replacedRange, newText: patch.newText } : {}),
        };
      }
      return { applied: false };
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 4. KiCad PCB (.kicad_pcb) footprint writeback via @modelscript/kicad ──
  if (isKicadPcb && params.kind === "gizmo") {
    try {
      const { patchKiCadFootprintTransform } = await import("@modelscript/kicad");
      const mode: "translate" | "rotate" | "scale" = payload.mode ?? "translate";
      const patch = patchKiCadFootprintTransform(source, String(payload.componentName ?? ""), {
        mode,
        delta: payload.delta,
        newPosition: payload.newPosition,
        newRotation: payload.newRotation,
        refdes: sourceMetadata?.refdes,
        boardScale: sourceMetadata?.boardScale,
      });
      if (patch.locked) {
        return {
          applied: false,
          locked: true,
          lockReason: patch.lockReason ?? "KiCad footprint transform is locked.",
        };
      }
      if (patch.applied) {
        return {
          applied: true,
          updatedSource: patch.updatedSource,
          ...(patch.replacedRange ? { replacedRange: patch.replacedRange, newText: patch.newText } : {}),
        };
      }
      return { applied: false };
    } catch (err: unknown) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  return { applied: false };
}
