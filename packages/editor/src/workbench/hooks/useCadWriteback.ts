// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  type CadComponent,
  type CommitAssemblyJointPayload,
  type CommitDeleteFacePayload,
  type CommitDimensionPayload,
  type CommitEdgeBlendPayload,
  type CommitFaceTagPayload,
  type CommitPatternPayload,
  type CommitPushPullPayload,
  type CommitShellPayload,
  type CommitSketchPayload,
  type GizmoCommitPayload,
} from "@modelscript/cad-viewer";
import { patchModelicaCadAnnotation, type DynamicBindingConfig } from "@modelscript/cad/binding-writer";
import type { editor } from "monaco-editor";
import type React from "react";
import { useCallback } from "react";
import { useEditorToast as useToast } from "../../host";
import { applyCadEditInEditor, type ApplyCadEditParams } from "../util/lsp-bridge";

export interface UseCadWritebackOptions {
  editor: editor.ICodeEditor | null;
  editorValue: string;
  documentUri: string;
  dialect: string;
  setCadComponents: React.Dispatch<React.SetStateAction<CadComponent[]>>;
  onSourceUpdated?: ((nextSource: string) => void) | undefined;
  onPromotedOverlayFile?: ((fileName: string, content: string) => void) | undefined;
}

export function useCadWriteback({
  editor,
  editorValue,
  documentUri,
  dialect,
  setCadComponents,
  onSourceUpdated,
  onPromotedOverlayFile,
}: UseCadWritebackOptions) {
  const toast = useToast();

  // ── Dynamic CAD geometry binding save & code writeback ──
  const handleSaveCadBindings = useCallback(
    (componentName: string, bindings: DynamicBindingConfig[]) => {
      if (!editor) return;
      const currentCode = editor.getValue();
      const patch = patchModelicaCadAnnotation(currentCode, componentName, { bindings });

      if (patch.updatedSource !== currentCode) {
        editor.setValue(patch.updatedSource);
      }

      setCadComponents((prev) =>
        prev.map((c) =>
          c.name === componentName
            ? {
                ...c,
                dynamicBindings: bindings.map((b) => ({
                  property: b.property as "position" | "rotation" | "scale",
                  index: b.index ?? 0,
                  variable: b.variable,
                  unit: b.unit,
                  scale: b.scale,
                  offset: b.offset,
                  format: b.format,
                })),
              }
            : c,
        ),
      );
    },
    [editor, setCadComponents],
  );

  // ── 3D Direct-Manipulation CAD Edit Writeback (Gizmo / Dimension / Face Tag / Assembly Joint / B-Rep) ──
  const commitCadEdit = useCallback(
    async (
      kind: ApplyCadEditParams["kind"],
      payload:
        | GizmoCommitPayload
        | CommitDimensionPayload
        | CommitFaceTagPayload
        | CommitAssemblyJointPayload
        | CommitPushPullPayload
        | CommitEdgeBlendPayload
        | CommitShellPayload
        | CommitDeleteFacePayload
        | CommitSketchPayload
        | CommitPatternPayload
        | Record<string, unknown>,
    ) => {
      const liveSource = editor?.getValue() ?? editorValue;
      try {
        const res = await applyCadEditInEditor({
          uri: documentUri,
          documentText: liveSource,
          languageId: dialect,
          kind,
          payload,
        });
        if (res.locked) {
          const msg = res.lockReason || "This CAD parameter is locked and cannot be edited directly.";
          console.warn("[CAD Direct Edit]", msg);
          toast.warning(msg);
          return;
        }
        if (!res.applied) {
          if (res.error) {
            console.warn("[CAD Direct Edit]", res.error);
            toast.warning(res.error);
          }
          return;
        }
        if (kind === "promote_step_to_msx" && res.suggestedFilename && res.updatedSource && onPromotedOverlayFile) {
          onPromotedOverlayFile(res.suggestedFilename, res.updatedSource);
          return;
        }
        if (!editor) {
          const nextSource =
            typeof res.updatedSource === "string"
              ? res.updatedSource
              : res.replacedRange && typeof res.newText === "string"
                ? liveSource.slice(0, res.replacedRange.startOffset) +
                  res.newText +
                  liveSource.slice(res.replacedRange.endOffset)
                : null;
          if (nextSource !== null && nextSource !== liveSource) {
            onSourceUpdated?.(nextSource);
          }
          return;
        }
        const model = editor.getModel();
        if (model && res.replacedRange && typeof res.newText === "string") {
          const startPos = model.getPositionAt(res.replacedRange.startOffset);
          const endPos = model.getPositionAt(res.replacedRange.endOffset);
          editor.pushUndoStop();
          editor.executeEdits("cad-direct-edit", [
            {
              range: {
                startLineNumber: startPos.lineNumber,
                startColumn: startPos.column,
                endLineNumber: endPos.lineNumber,
                endColumn: endPos.column,
              },
              text: res.newText,
              forceMoveMarkers: true,
            },
          ]);
          editor.pushUndoStop();
        } else if (typeof res.updatedSource === "string" && res.updatedSource !== liveSource) {
          if (model) {
            editor.pushUndoStop();
            editor.executeEdits("cad-direct-edit", [
              {
                range: model.getFullModelRange(),
                text: res.updatedSource,
                forceMoveMarkers: true,
              },
            ]);
            editor.pushUndoStop();
          } else {
            editor.setValue(res.updatedSource);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[CAD Direct Edit] Failed to apply edit:", msg);
        toast.error(`CAD edit failed: ${msg}`);
      }
    },
    [editor, editorValue, documentUri, dialect, toast, onSourceUpdated, onPromotedOverlayFile],
  );

  const handleCommitCadGizmoDelta = useCallback(
    (payload: GizmoCommitPayload) => {
      void commitCadEdit("gizmo", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadDimensionDelta = useCallback(
    (payload: CommitDimensionPayload) => {
      void commitCadEdit("dimension", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadFaceTag = useCallback(
    (payload: CommitFaceTagPayload) => {
      void commitCadEdit("face_tag", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadAssemblyJoint = useCallback(
    (payload: CommitAssemblyJointPayload) => {
      void commitCadEdit("assembly_joint", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadPushPull = useCallback(
    (payload: CommitPushPullPayload) => {
      void commitCadEdit("push_pull", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadEdgeBlend = useCallback(
    (payload: CommitEdgeBlendPayload) => {
      void commitCadEdit(payload.blendKind === "chamfer" ? "chamfer_edge" : "fillet_edge", {
        componentName: payload.componentName,
        edgeIds: payload.edgeIds,
        radius: payload.blendKind === "fillet" ? payload.amount : undefined,
        distance: payload.blendKind === "chamfer" ? payload.amount : undefined,
        sourceMetadata: payload.sourceMetadata,
      });
    },
    [commitCadEdit],
  );

  const handleCommitCadShell = useCallback(
    (payload: CommitShellPayload) => {
      void commitCadEdit("shell_face", {
        componentName: payload.componentName,
        faceId: payload.openFaceIds[0],
        thickness: payload.thickness,
        sourceMetadata: payload.sourceMetadata,
      });
    },
    [commitCadEdit],
  );

  const handleCommitCadDeleteFace = useCallback(
    (payload: CommitDeleteFacePayload) => {
      void commitCadEdit("delete_face", {
        componentName: payload.componentName,
        faceId: payload.faceIds[0],
        sourceMetadata: payload.sourceMetadata,
      });
    },
    [commitCadEdit],
  );

  const handlePromoteStepToMsx = useCallback(() => {
    void commitCadEdit("promote_step_to_msx", {});
  }, [commitCadEdit]);

  const handleCommitCadSketch = useCallback(
    (payload: CommitSketchPayload) => {
      void commitCadEdit("commit_sketch", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadPattern = useCallback(
    (payload: CommitPatternPayload) => {
      void commitCadEdit(payload.kind === "circular" ? "circular_pattern" : "linear_pattern", {
        componentName: payload.componentName,
        pattern: {
          kind: payload.kind,
          axis: payload.axis,
          spacing: payload.spacing,
          totalAngleDeg: payload.totalAngleDeg,
          count: payload.count,
        },
      });
    },
    [commitCadEdit],
  );

  const handleToggleSuppressCadFeature = useCallback(
    (featureId: string) => {
      void commitCadEdit("toggle_suppress_feature", { featureId });
    },
    [commitCadEdit],
  );

  const handleUpdateCadParameter = useCallback(
    (name: string, value: number | boolean | string) => {
      void commitCadEdit("update_parameter", { parameterName: name, newValue: value });
    },
    [commitCadEdit],
  );

  const handleEditCadFeature = useCallback(
    (featureId: string, updatedArgs?: Record<string, number | boolean | string | readonly number[]>) => {
      if (updatedArgs) {
        void commitCadEdit("edit_feature", { featureId, updatedArgs });
      }
    },
    [commitCadEdit],
  );

  const handleCommitCadMate = useCallback(
    (payload: { kind: string; partA: string; faceIdA: string; partB: string; faceIdB: string }) => {
      void commitCadEdit("mate", {
        mateKind: payload.kind,
        componentName: payload.partA,
        faceId: payload.faceIdA,
        partnerComponent: payload.partB,
        partnerFaceId: payload.faceIdB,
      });
    },
    [commitCadEdit],
  );

  const handleCommitCadHole = useCallback(
    (payload: { diameter?: number | undefined; depth?: number | undefined; holeKind?: string | undefined }) => {
      void commitCadEdit("hole", payload);
    },
    [commitCadEdit],
  );

  const handleCommitCadMirror = useCallback(
    (mirrorPlane: "XY" | "XZ" | "YZ") => {
      void commitCadEdit("mirror", { mirrorPlane });
    },
    [commitCadEdit],
  );

  const handleCommitCadDraft = useCallback(
    (angleDeg: number) => {
      void commitCadEdit("draft", { angleDeg });
    },
    [commitCadEdit],
  );

  return {
    handleSaveCadBindings,
    handleCommitCadGizmoDelta,
    handleCommitCadDimensionDelta,
    handleCommitCadFaceTag,
    handleCommitCadAssemblyJoint,
    handleCommitCadPushPull,
    handleCommitCadEdgeBlend,
    handleCommitCadShell,
    handleCommitCadDeleteFace,
    handlePromoteStepToMsx,
    handleCommitCadSketch,
    handleCommitCadPattern,
    handleToggleSuppressCadFeature,
    handleUpdateCadParameter,
    handleEditCadFeature,
    handleCommitCadMate,
    handleCommitCadHole,
    handleCommitCadMirror,
    handleCommitCadDraft,
  };
}
