// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Live IDE & WebGPU Viewport Bridge.
 *
 * Bridges webview UI interactions (hover/click pick, 3D surface drag gizmo,
 * parameter slider updates, structural feature creation, WGSL shader sync,
 * and Dual Contouring mesh requests) directly to `CadCommandBus`.
 */

import type { AddFeature3DAction, Drag3DOptions, Drag3DSyncResult, SurfacePickResult } from "./bidirectional-sync.js";
import type { CadCommandBus } from "./cad-command-bus.js";
import type { DualContourStats, Point3Tuple } from "./sdf-tape.js";
import type { ShapeOptimizationResult, ShapeOptimizationSpec } from "./shape-optimizer.js";
import { packSdfParamsBuffer, type WgslCodegenOptions, type WgslShaderBundle } from "./wgsl-codegen.js";

export type CadViewportMessage =
  | { readonly type: "cadKernelLoad"; readonly source: string }
  | { readonly type: "cadKernelSetParam"; readonly name: string; readonly value: number }
  | { readonly type: "cadKernelPick"; readonly point: Point3Tuple }
  | {
      readonly type: "cadKernelDrag";
      readonly pickPoint: Point3Tuple;
      readonly targetPoint: Point3Tuple;
      readonly options?: Drag3DOptions | undefined;
    }
  | { readonly type: "cadKernelAddFeature"; readonly action: AddFeature3DAction }
  | { readonly type: "cadKernelOptimize"; readonly spec: ShapeOptimizationSpec }
  | {
      readonly type: "cadKernelRequestMesh";
      readonly min: Point3Tuple;
      readonly max: Point3Tuple;
      readonly depth?: number | undefined;
    }
  | { readonly type: "cadKernelRequestWgsl"; readonly options?: WgslCodegenOptions | undefined }
  | { readonly type: "cadKernelUndo" }
  | { readonly type: "cadKernelRedo" };

export type CadViewportResponse =
  | {
      readonly type: "cadKernelState";
      readonly source: string;
      readonly params: Record<string, number>;
      readonly paramBuffer: number[];
    }
  | { readonly type: "cadKernelPickResult"; readonly pick: SurfacePickResult }
  | {
      readonly type: "cadKernelDragResult";
      readonly drag: Drag3DSyncResult;
      readonly params: Record<string, number>;
      readonly paramBuffer: number[];
      readonly sourceChanged: boolean;
    }
  | {
      readonly type: "cadKernelOptimizeResult";
      readonly optimization: ShapeOptimizationResult;
      readonly paramBuffer: number[];
    }
  | {
      readonly type: "cadKernelMeshResult";
      readonly stats: DualContourStats;
      readonly vertices: number[];
      readonly normals: number[];
      readonly indices: number[];
      readonly provenanceIds: number[];
    }
  | {
      readonly type: "cadKernelWgslResult";
      readonly bundle: WgslShaderBundle;
      readonly paramBuffer: number[];
    };

export class CadViewportBridge {
  readonly bus: CadCommandBus;

  constructor(bus: CadCommandBus) {
    this.bus = bus;
  }

  private currentParamBuffer(): number[] {
    const names = this.bus.session.builder.getParamNames();
    return Array.from(packSdfParamsBuffer(this.bus.session.builder, names));
  }

  handleMessage(msg: CadViewportMessage): CadViewportResponse {
    switch (msg.type) {
      case "cadKernelLoad":
        this.bus.execute({ id: "cad.load_source", source: msg.source });
        return {
          type: "cadKernelState",
          source: this.bus.session.getSource(),
          params: this.bus.session.getParams(),
          paramBuffer: this.currentParamBuffer(),
        };

      case "cadKernelSetParam":
        this.bus.execute({ id: "cad.set_param", name: msg.name, value: msg.value });
        return {
          type: "cadKernelState",
          source: this.bus.session.getSource(),
          params: this.bus.session.getParams(),
          paramBuffer: this.currentParamBuffer(),
        };

      case "cadKernelPick": {
        const res = this.bus.execute({ id: "cad.pick_surface", point: msg.point });
        if (res.id !== "cad.pick_surface") throw new Error("Unexpected command result.");
        return { type: "cadKernelPickResult", pick: res.pick };
      }

      case "cadKernelDrag": {
        const res = this.bus.execute({
          id: "cad.drag_surface",
          pickPoint: msg.pickPoint,
          targetPoint: msg.targetPoint,
          options: msg.options,
        });
        if (res.id !== "cad.drag_surface") throw new Error("Unexpected command result.");
        return {
          type: "cadKernelDragResult",
          drag: res.result,
          params: this.bus.session.getParams(),
          paramBuffer: this.currentParamBuffer(),
          sourceChanged: res.result.applied,
        };
      }

      case "cadKernelAddFeature":
        this.bus.execute({ id: "cad.add_feature", action: msg.action });
        return {
          type: "cadKernelState",
          source: this.bus.session.getSource(),
          params: this.bus.session.getParams(),
          paramBuffer: this.currentParamBuffer(),
        };

      case "cadKernelOptimize": {
        const res = this.bus.execute({ id: "cad.optimize_shape", spec: msg.spec });
        if (res.id !== "cad.optimize_shape") throw new Error("Unexpected command result.");
        return {
          type: "cadKernelOptimizeResult",
          optimization: res.result,
          paramBuffer: this.currentParamBuffer(),
        };
      }

      case "cadKernelRequestMesh": {
        const res = this.bus.execute({
          id: "cad.extract_mesh",
          min: msg.min,
          max: msg.max,
          depth: msg.depth,
        });
        if (res.id !== "cad.extract_mesh") throw new Error("Unexpected command result.");
        return {
          type: "cadKernelMeshResult",
          stats: res.mesh.stats,
          vertices: Array.from(res.mesh.vertices),
          normals: Array.from(res.mesh.normals),
          indices: Array.from(res.mesh.indices),
          provenanceIds: Array.from(res.mesh.provenanceIds),
        };
      }

      case "cadKernelRequestWgsl": {
        const res = this.bus.execute({ id: "cad.compile_wgsl", options: msg.options });
        if (res.id !== "cad.compile_wgsl") throw new Error("Unexpected command result.");
        return {
          type: "cadKernelWgslResult",
          bundle: res.bundle,
          paramBuffer: Array.from(packSdfParamsBuffer(this.bus.session.builder, res.bundle.paramLayout)),
        };
      }

      case "cadKernelUndo":
        this.bus.execute({ id: "cad.undo" });
        return {
          type: "cadKernelState",
          source: this.bus.session.getSource(),
          params: this.bus.session.getParams(),
          paramBuffer: this.currentParamBuffer(),
        };

      case "cadKernelRedo":
        this.bus.execute({ id: "cad.redo" });
        return {
          type: "cadKernelState",
          source: this.bus.session.getSource(),
          params: this.bus.session.getParams(),
          paramBuffer: this.currentParamBuffer(),
        };
    }
  }
}
