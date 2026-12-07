// SPDX-License-Identifier: AGPL-3.0-or-later

export * from "./cam-roundtrip.js";
export * from "./centroid.js";
export * from "./edif.js";
export * from "./gerber-import.js";
export * from "./gerber.js";
export * from "./idx.js";
export * from "./ipc2581-import.js";
export * from "./ipc2581.js";
export * from "./netlist.js";
export * from "./odb-import.js";
export * from "./odb.js";
export * from "./specctra.js";

// Rendering engine
export { DEFAULT_LAYERS, PCBRenderer } from "./engine/renderer.js";
export type {
  Camera,
  Color,
  DRCMarker,
  LayerConfig,
  Point2D,
  RatsnestLine,
  RenderPad,
  RenderTrace,
  RenderVia,
} from "./engine/renderer.js";

// Interactive router
export { DEFAULT_ROUTING_RULES, PCBRouter, smoothPolylineArcs } from "./engine/router.js";
export type {
  CornerStyle,
  DiffPairRoutesResult,
  ObstacleMode,
  RouterCollision,
  RouterEvent,
  RouterEventHandler,
  RouterState,
  RoutingMode,
  RoutingRules,
  ShovedTraceDelta,
  ShovedViaDelta,
} from "./engine/router.js";

// Design rule checking
export {
  CM_ADVANCED_HDI_RULES,
  CM_STANDARD_RULES,
  DEFAULT_DESIGN_RULES,
  pairwiseNetKey,
  runDRC,
} from "./engine/drc.js";
export type {
  DRCInput,
  DRCPad,
  DRCResult,
  DRCSeverity,
  DRCViolation,
  DesignRules,
  DfaComponentInfo,
} from "./engine/drc.js";
export * from "./engine/fab-dfm.js";

// 3D Populated PCBA Assembly & Enclosure Clearance
export * from "./pcba-3d.js";

// Procedural 3D PCBA Scene, CameraTour Flythrough & Auto-Layout Tapeout
export * from "./pcb-3d-scene.js";
export * from "./pcb-step-export.js";
export * from "./pcb-tapeout.js";
export * from "./polygon-bool.js";
export {
  parseKiCadWrlShapes,
  parseObjAsWrlShapes,
  parseStepAsWrlShapes,
  resolveModelAssetText,
} from "./vrml-loader.js";
export type { ParsedWrlShape } from "./vrml-loader.js";

// Regulatory & Materials Declarations (IPC-1752A, CMRT, RoHS/REACH)
export * from "./regulatory.js";

// Rigid-Flex / Multi-Board Stackups & Clean-Room Eagle / Altium / OrCAD / Allegro Importers
export * from "./importers/altium-ascii.js";
export * from "./importers/altium-binary.js";
export * from "./importers/eagle-xml.js";
export * from "./importers/easyeda-pro.js";
export * from "./importers/ole-cfb.js";
export * from "./importers/orcad-allegro.js";
export * from "./rigid-flex.js";

// Multi-Layer PathFinder Autorouter & Automated BGA Escape Fanout
export * from "./engine/autorouter.js";
export { fanoutBgaPackages } from "./engine/bga-fanout.js";
export type {
  BgaBallFanoutInfo,
  BgaBallStrategy,
  BgaComponentFanoutSummary,
  BgaFanoutOptions,
  BgaFanoutResult,
  BgaFanoutStyle,
  BgaQuadrant,
} from "./engine/bga-fanout.js";

// Interactive PCB Editor Controller
export { PcbEditorController } from "./engine/pcb-editor-controller.js";
export type {
  ECADPoint,
  EcoUpdateOptions,
  MoveComponentOptions,
  PCBTrack,
  PCBTrackInput,
  PCBVia,
  PCBViaInput,
  PcbCommandSummary,
  PcbEditorControllerOptions,
  PcbEditorEvent,
  PcbEditorEventType,
  PcbEditorListener,
  PcbEditorSnapshot,
  PcbEditorState,
  PcbSelection,
  RatsnestEdge,
  RotateComponentOptions,
} from "./engine/pcb-editor-controller.js";

// Spatial Index for High-Density ECAD Rendering & Hit-Testing
export * from "./engine/spatial-index.js";

// PCB Manufacturing Panelization (V-Score & Mouse-Bites)
export * from "./panelizer.js";

// Constraint-Aware Auto-Placer & Automatic 3D PCB Enclosure Generator
export * from "./engine/autoplacer.js";
export * from "./pcb-enclosure.js";

// Multiplayer CRDT PCB Collaboration & In-Browser MCU Firmware Simulator (Arduino + RV32I)
export * from "./engine/mcu-firmware-sim.js";
export * from "./engine/pcb-collab.js";
export * from "./engine/rv32i-core.js";

// Dedicated Footprint & Symbol Library Editors
export * from "./engine/library-editor.js";

// WebAssembly ECAD Kernels (Grid A* Router & Copper Zone-Fill Rasterizer)
export {
  ASTAR_FLAG_OCC_BLOCKED,
  ASTAR_FLAG_OWN_CENTER,
  ASTAR_FLAG_STATIC_BLOCKED,
  ZonePadShapeCode,
  isEcadWasmAvailable,
  wasmEcadAstarRouteGrid,
  wasmEcadZoneFillRasterize,
} from "./wasm-ecad.js";
export type {
  WasmAstarRouteGridInput,
  WasmZoneFillInput,
  WasmZoneFillResult,
  WasmZonePolygonExclusion,
} from "./wasm-ecad.js";
