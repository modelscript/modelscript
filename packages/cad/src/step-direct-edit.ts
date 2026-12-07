// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Dual-Mode STEP Direct Editing & Parametric .msx Overlay.
 *
 * Mode A ("Plasticity Mode"): Applies direct geometric mutations (planar face
 * push/pull, edge fillet/chamfer annotations, shell/defeature markers) directly
 * onto ISO-10303-21 Part-21 STEP source text while preserving PRODUCT,
 * assembly, and AP242 PMI metadata.
 *
 * Mode B ("Promote to Parametric"): Generates a clean non-destructive `.msx`
 * parametric overlay referencing `importStep(...)` with named variables and
 * sequential B-Rep feature operations.
 */

import type { Vec3 } from "./types.js";
import type { CSGWorker } from "./worker.js";

export type DirectStepEditKind = "push_pull" | "fillet_edge" | "chamfer_edge" | "shell_face" | "delete_face";

export interface DirectStepEditRequest {
  readonly kind: DirectStepEditKind;
  readonly componentName?: string | undefined;
  readonly faceId?: string | undefined;
  readonly edgeIds?: readonly string[] | undefined;
  readonly distance?: number | undefined;
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly normal?: Vec3 | undefined;
  readonly centroid?: Vec3 | undefined;
}

export interface DirectStepEditResult {
  readonly applied: boolean;
  readonly updatedStep: string;
  readonly summary: string;
  readonly warnings: readonly string[];
}

export interface ParametricMsxOverlayResult {
  readonly suggestedFilename: string;
  readonly msxSource: string;
}

function fmtNum(n: number): string {
  return Number(n.toFixed(6)).toString();
}

function normalizeVec(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function insertStepProvenanceComment(stepSource: string, commentLine: string): string {
  const endSecIdx = stepSource.indexOf("ENDSEC;");
  if (endSecIdx >= 0) {
    return `${stepSource.slice(0, endSecIdx)}/* ${commentLine} */\n${stepSource.slice(endSecIdx)}`;
  }
  return `/* ${commentLine} */\n${stepSource}`;
}

/**
 * Mode A ("Plasticity Mode"): Mutates ISO-10303-21 Part-21 STEP geometry in place
 * while keeping PRODUCT, AP242 PMI, and styling entities intact.
 */
export function applyDirectStepEdit(stepSource: string, edit: DirectStepEditRequest): DirectStepEditResult {
  const trimmed = stepSource.trim();
  if (!trimmed.includes("DATA;") || !trimmed.includes("END-ISO-10303-21;")) {
    return {
      applied: false,
      updatedStep: stepSource,
      summary: "Source is not a valid ISO-10303-21 STEP file.",
      warnings: ["Invalid STEP Part-21 envelope."],
    };
  }

  const warnings: string[] = [];

  if (edit.kind === "push_pull") {
    const distance = edit.distance ?? 0;
    if (Math.abs(distance) < 1e-9) {
      return {
        applied: false,
        updatedStep: stepSource,
        summary: "Zero push/pull distance.",
        warnings,
      };
    }

    const normal = normalizeVec(edit.normal ?? [0, 0, 1]);
    const centroid = edit.centroid;
    const dx = normal[0] * distance;
    const dy = normal[1] * distance;
    const dz = normal[2] * distance;

    let movedCount = 0;
    const pointRe =
      /(#\d+\s*=\s*CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*)([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(\s*\)\s*\)\s*;)/g;

    const updated = stepSource.replace(
      pointRe,
      (full, prefix: string, sx: string, sy: string, sz: string, suffix: string) => {
        const x = Number.parseFloat(sx);
        const y = Number.parseFloat(sy);
        const z = Number.parseFloat(sz);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return full;

        // If a face centroid was provided, only move points coplanar with that face
        if (centroid) {
          const signedDist =
            (x - centroid[0]) * normal[0] + (y - centroid[1]) * normal[1] + (z - centroid[2]) * normal[2];
          const tol = Math.max(1e-2, Math.hypot(x, y, z) * 1e-4);
          if (Math.abs(signedDist) > tol) {
            return full;
          }
        }

        movedCount++;
        return `${prefix}${fmtNum(x + dx)}, ${fmtNum(y + dy)}, ${fmtNum(z + dz)}${suffix}`;
      },
    );

    if (movedCount === 0) {
      warnings.push("No coplanar CARTESIAN_POINT entities matched the selected face plane.");
      return {
        applied: false,
        updatedStep: stepSource,
        summary: "No coplanar STEP points matched for push/pull.",
        warnings,
      };
    }

    const stamped = insertStepProvenanceComment(
      updated,
      `ModelScript Direct Push/Pull (${edit.faceId ?? "face"}: ${fmtNum(distance)}, moved ${movedCount} points)`,
    );
    return {
      applied: true,
      updatedStep: stamped,
      summary: `Translated ${movedCount} STEP points on ${edit.faceId ?? "face"} by ${fmtNum(distance)}.`,
      warnings,
    };
  }

  if (edit.kind === "delete_face" && edit.faceId) {
    const faceNumMatch = /(\d+)$/.exec(edit.faceId);
    const note = `ModelScript Defeature Request: delete_face(${edit.faceId})`;
    if (!faceNumMatch) {
      warnings.push(`Could not map face token '${edit.faceId}' to an ADVANCED_FACE ID.`);
    }
    warnings.push("Topological healing of deleted faces requires OpenCascade B-Rep rebuild on export.");
    return {
      applied: true,
      updatedStep: insertStepProvenanceComment(stepSource, note),
      summary: `Recorded B-Rep defeaturing operation for ${edit.faceId}.`,
      warnings,
    };
  }

  const label =
    edit.kind === "fillet_edge"
      ? `fillet(edges=[${(edit.edgeIds ?? []).join(",")}], radius=${fmtNum(edit.radius ?? 1)})`
      : edit.kind === "chamfer_edge"
        ? `chamfer(edges=[${(edit.edgeIds ?? []).join(",")}], distance=${fmtNum(edit.distance ?? 1)})`
        : `shell(openFaces=[${edit.faceId ?? ""}], thickness=${fmtNum(edit.thickness ?? 2)})`;

  warnings.push("Recorded direct B-Rep modifier in STEP header; promote to .msx for full parametric history.");
  return {
    applied: true,
    updatedStep: insertStepProvenanceComment(stepSource, `ModelScript Direct Edit: ${label}`),
    summary: `Applied ${edit.kind} metadata to STEP document.`,
    warnings,
  };
}

/**
 * Mode B ("Promote to Parametric"): Generates a non-destructive `.msx` CAD file
 * importing the source `.step` part and expressing direct edits as parametric features.
 */
export function generateParametricMsxOverlay(
  stepFilePath: string,
  edit?: DirectStepEditRequest,
): ParametricMsxOverlayResult {
  const normalizedPath = stepFilePath.replace(/^file:\/\//i, "").split(/[?#]/)[0] ?? "part.step";
  const baseName =
    normalizedPath
      .split("/")
      .pop()
      ?.replace(/\.(step|stp)$/i, "") || "part";
  const suggestedFilename = `${baseName}.cad.msx`;

  const lines: string[] = [
    `// Parametric CAD overlay promoted from ${normalizedPath}`,
    `let base_solid = importStep("${normalizedPath}");`,
  ];

  if (!edit) {
    lines.push("let model_out = base_solid;");
    lines.push("return model_out;");
    return { suggestedFilename, msxSource: `${lines.join("\n")}\n` };
  }

  if (edit.kind === "push_pull") {
    const dist = fmtNum(edit.distance ?? 5.0);
    const faceId = edit.faceId ?? "face_0";
    lines.push(`let push_offset: f64 = ${dist};`);
    lines.push(`let model_out = offsetFace(base_solid, faces: ["${faceId}"], distance: push_offset);`);
  } else if (edit.kind === "fillet_edge") {
    const r = fmtNum(edit.radius ?? 2.0);
    const edges = (edit.edgeIds && edit.edgeIds.length > 0 ? edit.edgeIds : ["edge_0"]).map((e) => `"${e}"`).join(", ");
    lines.push(`let fillet_radius: f64 = ${r};`);
    lines.push(`let model_out = fillet(base_solid, edges: [${edges}], radius: fillet_radius);`);
  } else if (edit.kind === "chamfer_edge") {
    const d = fmtNum(edit.distance ?? 1.5);
    const edges = (edit.edgeIds && edit.edgeIds.length > 0 ? edit.edgeIds : ["edge_0"]).map((e) => `"${e}"`).join(", ");
    lines.push(`let chamfer_dist: f64 = ${d};`);
    lines.push(`let model_out = chamfer(base_solid, edges: [${edges}], distance: chamfer_dist);`);
  } else if (edit.kind === "shell_face") {
    const t = fmtNum(edit.thickness ?? 2.0);
    const faceId = edit.faceId ?? "face_0";
    lines.push(`let wall_thickness: f64 = ${t};`);
    lines.push(`let model_out = shell(base_solid, thickness: wall_thickness, openFaces: ["${faceId}"]);`);
  } else {
    const faceId = edit.faceId ?? "face_0";
    lines.push(`let model_out = deleteFaces(base_solid, faces: ["${faceId}"]);`);
  }

  lines.push("return model_out;");
  return {
    suggestedFilename,
    msxSource: `${lines.join("\n")}\n`,
  };
}

/**
 * Mode A+ ("Plasticity Mode with OCCT B-Rep Kernel"): Applies fillet, chamfer,
 * shell, or B-Rep face defeaturing directly to an ISO-10303-21 STEP file using
 * OpenCascade WASM when available, falling back cleanly to `applyDirectStepEdit`.
 */
export function applyDirectStepEditWithOcct(
  stepSource: string,
  edit: DirectStepEditRequest,
  worker?: CSGWorker | null,
): DirectStepEditResult {
  if (!worker) {
    return applyDirectStepEdit(stepSource, edit);
  }
  const oc = worker.getRawOcctInstance();
  if (!oc?.STEPControl_Reader_1 || !oc.FS?.writeFile) {
    return applyDirectStepEdit(stepSource, edit);
  }

  if (edit.kind === "push_pull") {
    return applyDirectStepEdit(stepSource, edit);
  }

  const inPath = "/tmp/modelscript_direct_edit_in.step";
  const reader = new oc.STEPControl_Reader_1();
  try {
    oc.FS.writeFile(inPath, stepSource);
    reader.ReadFile(inPath);
    reader.TransferRoots();
    const shape = reader.OneShape();

    if (edit.kind === "delete_face" && edit.faceId && oc.BRepAlgoAPI_Defeaturing && oc.TopAbs_ShapeEnum.TopAbs_FACE) {
      const m = /(\d+)$/.exec(edit.faceId);
      const targetIdx = m ? Number.parseInt(m[1]!, 10) : 0;
      const def = new oc.BRepAlgoAPI_Defeaturing();
      try {
        def.SetShape(shape);
        const exp = new oc.TopExp_Explorer_2(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
        let idx = 0;
        try {
          while (exp.More()) {
            if (idx === targetIdx) def.AddFaceToRemove(exp.Current());
            idx++;
            exp.Next();
          }
        } finally {
          exp.delete();
        }
        def.Build();
        if (def.IsDone()) {
          const outShape = def.Shape();
          try {
            return {
              applied: true,
              updatedStep: worker.exportShapeToStep(outShape),
              summary: `Defeatured face ${edit.faceId} via OpenCascade BRepAlgoAPI_Defeaturing.`,
              warnings: [],
            };
          } finally {
            outShape.delete?.();
          }
        }
      } finally {
        def.delete();
      }
    }

    if (
      (edit.kind === "fillet_edge" || edit.kind === "chamfer_edge") &&
      oc.TopAbs_ShapeEnum.TopAbs_EDGE &&
      oc.TopoDS.Edge_1
    ) {
      const isChamfer = edit.kind === "chamfer_edge";
      const amount = isChamfer ? (edit.distance ?? 1.5) : (edit.radius ?? 2.0);
      const builder = isChamfer
        ? oc.BRepFilletAPI_MakeChamfer && new oc.BRepFilletAPI_MakeChamfer(shape)
        : oc.BRepFilletAPI_MakeFillet && new oc.BRepFilletAPI_MakeFillet(shape, oc.ChFi3d_FilletShape?.ChFi3d_Rational);
      if (builder) {
        try {
          const edgeIdxSet = new Set<number>();
          for (const id of edit.edgeIds ?? []) {
            const m = /(\d+)$/.exec(id);
            if (m) edgeIdxSet.add(Number.parseInt(m[1]!, 10));
          }
          const exp = new oc.TopExp_Explorer_2(
            shape,
            oc.TopAbs_ShapeEnum.TopAbs_EDGE,
            oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
          );
          let idx = 0;
          let added = 0;
          try {
            while (exp.More()) {
              if (edgeIdxSet.size === 0 || edgeIdxSet.has(idx)) {
                const e = oc.TopoDS.Edge_1(exp.Current());
                try {
                  builder.Add_2(amount, e);
                  added++;
                } finally {
                  e.delete?.();
                }
              }
              idx++;
              exp.Next();
            }
          } finally {
            exp.delete();
          }
          if (added > 0) {
            builder.Build();
            if (builder.IsDone()) {
              const outShape = builder.Shape();
              try {
                return {
                  applied: true,
                  updatedStep: worker.exportShapeToStep(outShape),
                  summary: `Applied OCCT ${isChamfer ? "chamfer" : "fillet"} directly to STEP B-Rep.`,
                  warnings: [],
                };
              } finally {
                outShape.delete?.();
              }
            }
          }
        } finally {
          builder.delete();
        }
      }
    }
    shape.delete?.();
  } catch {
    // Fall back to pure-TS Part-21 edit
  } finally {
    try {
      oc.FS.unlink?.(inPath);
    } catch {
      /* ignore cleanup error */
    }
    reader.delete?.();
  }

  return applyDirectStepEdit(stepSource, edit);
}
