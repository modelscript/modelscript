// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Unified CAD Command Bus.
 *
 * Single typed command interface driving `BidirectionalCadSession`, Dual Contouring,
 * and WebGPU WGSL compilation uniformly across CLI, IDE viewer, scripts, and MCP.
 */

import type {
  AddFeature3DAction,
  BidirectionalCadSession,
  Drag3DOptions,
  Drag3DSyncResult,
  SurfacePickResult,
} from "./bidirectional-sync.js";
import {
  exportCadSessionToStep,
  exportCadSessionToStl,
  type CadStepExportResult,
  type CadStlExportResult,
} from "./cad-step-bridge.js";
import type { DualContourMeshResult, Point3Tuple } from "./sdf-tape.js";
import { optimizeCadShape, type ShapeOptimizationResult, type ShapeOptimizationSpec } from "./shape-optimizer.js";
import { compileSdfTapeToWgsl, type WgslCodegenOptions, type WgslShaderBundle } from "./wgsl-codegen.js";

export type CadCommand =
  | { readonly id: "cad.load_source"; readonly source: string }
  | { readonly id: "cad.get_source" }
  | { readonly id: "cad.set_param"; readonly name: string; readonly value: number }
  | { readonly id: "cad.get_params" }
  | { readonly id: "cad.pick_surface"; readonly point: Point3Tuple }
  | {
      readonly id: "cad.drag_surface";
      readonly pickPoint: Point3Tuple;
      readonly targetPoint: Point3Tuple;
      readonly options?: Drag3DOptions | undefined;
    }
  | { readonly id: "cad.add_feature"; readonly action: AddFeature3DAction }
  | { readonly id: "cad.optimize_shape"; readonly spec: ShapeOptimizationSpec }
  | {
      readonly id: "cad.extract_mesh";
      readonly min: Point3Tuple;
      readonly max: Point3Tuple;
      readonly depth?: number | undefined;
    }
  | { readonly id: "cad.compile_wgsl"; readonly options?: WgslCodegenOptions | undefined }
  | { readonly id: "cad.export_step"; readonly productName?: string | undefined }
  | {
      readonly id: "cad.export_stl";
      readonly min: Point3Tuple;
      readonly max: Point3Tuple;
      readonly depth?: number | undefined;
      readonly name?: string | undefined;
    }
  | { readonly id: "cad.undo" }
  | { readonly id: "cad.redo" };

export type CadCommandResult =
  | { readonly id: "cad.load_source"; readonly ok: true; readonly params: Record<string, number> }
  | { readonly id: "cad.get_source"; readonly source: string }
  | {
      readonly id: "cad.set_param";
      readonly ok: true;
      readonly params: Record<string, number>;
      readonly source: string;
    }
  | { readonly id: "cad.get_params"; readonly params: Record<string, number> }
  | { readonly id: "cad.pick_surface"; readonly pick: SurfacePickResult }
  | { readonly id: "cad.drag_surface"; readonly result: Drag3DSyncResult }
  | { readonly id: "cad.add_feature"; readonly source: string }
  | { readonly id: "cad.optimize_shape"; readonly result: ShapeOptimizationResult }
  | { readonly id: "cad.extract_mesh"; readonly mesh: DualContourMeshResult }
  | { readonly id: "cad.compile_wgsl"; readonly bundle: WgslShaderBundle }
  | { readonly id: "cad.export_step"; readonly step: CadStepExportResult }
  | { readonly id: "cad.export_stl"; readonly stl: CadStlExportResult }
  | { readonly id: "cad.undo"; readonly applied: boolean; readonly source: string }
  | { readonly id: "cad.redo"; readonly applied: boolean; readonly source: string };

const CAD_COMMAND_IDS = [
  "cad.load_source",
  "cad.get_source",
  "cad.set_param",
  "cad.get_params",
  "cad.pick_surface",
  "cad.drag_surface",
  "cad.add_feature",
  "cad.optimize_shape",
  "cad.extract_mesh",
  "cad.compile_wgsl",
  "cad.export_step",
  "cad.export_stl",
  "cad.undo",
  "cad.redo",
] as const;

export class CadCommandBus {
  readonly session: BidirectionalCadSession;

  constructor(session: BidirectionalCadSession) {
    this.session = session;
  }

  listCommands(): readonly string[] {
    return CAD_COMMAND_IDS;
  }

  execute(cmd: CadCommand): CadCommandResult {
    switch (cmd.id) {
      case "cad.load_source":
        this.session.loadSource(cmd.source);
        return { id: cmd.id, ok: true, params: this.session.getParams() };
      case "cad.get_source":
        return { id: cmd.id, source: this.session.getSource() };
      case "cad.set_param":
        this.session.setParam(cmd.name, cmd.value);
        return { id: cmd.id, ok: true, params: this.session.getParams(), source: this.session.getSource() };
      case "cad.get_params":
        return { id: cmd.id, params: this.session.getParams() };
      case "cad.pick_surface":
        return { id: cmd.id, pick: this.session.pickSurface(cmd.point) };
      case "cad.drag_surface":
        return {
          id: cmd.id,
          result: this.session.drag3DToCode(cmd.pickPoint, cmd.targetPoint, cmd.options),
        };
      case "cad.add_feature":
        return { id: cmd.id, source: this.session.addFeatureFrom3D(cmd.action) };
      case "cad.optimize_shape":
        return { id: cmd.id, result: optimizeCadShape(this.session, cmd.spec) };
      case "cad.extract_mesh":
        return {
          id: cmd.id,
          mesh: this.session.builder.extractDualContourMesh(
            this.session.getRootNode(),
            cmd.min,
            cmd.max,
            cmd.depth ?? 4,
          ),
        };
      case "cad.compile_wgsl":
        return {
          id: cmd.id,
          bundle: compileSdfTapeToWgsl(this.session.builder, this.session.getRootNode(), cmd.options),
        };
      case "cad.export_step":
        return {
          id: cmd.id,
          step: exportCadSessionToStep(this.session, cmd.productName),
        };
      case "cad.export_stl":
        return {
          id: cmd.id,
          stl: exportCadSessionToStl(this.session, cmd.min, cmd.max, cmd.depth ?? 4, cmd.name),
        };
      case "cad.undo":
        return { id: cmd.id, applied: this.session.undo(), source: this.session.getSource() };
      case "cad.redo":
        return { id: cmd.id, applied: this.session.redo(), source: this.session.getSource() };
    }
  }
}
