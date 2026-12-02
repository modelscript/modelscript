// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Polyglot VR Spatial Authoring Adapters & Dialect Router for `@modelscript/editor`.
 *
 * Bridges:
 *   - KiCad PCB (`.kicad_pcb`) -> `KiCadPcbSpatialAdapter` (wrapping `PcbVrEditSession`)
 *   - Diagram Languages (Modelica, SysML v2, SPICE, KiCad `.kicad_sch`, Simulink, etc.) -> `DiagramSpatialAdapter`
 *   - 3D CAD / Robotics (OpenSCAD, URDF, STEP, USD, FEA, CFD) -> `CadGizmoSpatialAdapter`
 */

import type { CadComponent } from "@modelscript/cad-viewer";
import type { PCBLayout } from "@modelscript/cad/ecad";
import type { DiagramEdge, DiagramNode } from "@modelscript/diagram/protocol";
import {
  boardMmToVr3d,
  PcbVrEditSession,
  vr3dToBoardMm,
  type PcbVrEditSnapshot,
} from "@modelscript/kicad/vr-edit-session";
import type { VrDiagramEdgeLike, VrDiagramNodeLike } from "@modelscript/rotunda";
import {
  CadGizmoSpatialAdapter,
  DiagramSpatialAdapter,
  SpatialAuthoringHost,
  type SpatialAuthoringAdapter,
  type SpatialAuthoringCapabilities,
  type SpatialConstraint3D,
  type SpatialDiagnosticPin3D,
  type SpatialEntity3D,
  type SpatialPort3D,
  type SpatialPortRef,
  type SpatialPoseDelta,
  type SpatialSourceDiffPayload,
  type SpatialValidationSnapshot,
} from "@modelscript/rotunda/spatial-authoring";
import { BUILTIN_KICAD_FOOTPRINT_CATALOG, placeFootprintInLayout } from "../../../internal/KiCadFootprintBrowser.js";

// ── KiCad PCB Spatial Adapter ─────────────────────────────────────────────────

export class KiCadPcbSpatialAdapter implements SpatialAuthoringAdapter {
  readonly languageId = "kicad";
  readonly displayName = "KiCad PCB Layout";
  readonly capabilities: SpatialAuthoringCapabilities = {
    move: "plane-xz",
    rotate: "step-90",
    connectPorts: false,
    instantiateFromLibrary: true,
    editParameters: true,
    liveValidation: true,
  };

  private session: PcbVrEditSession;
  private spawnUndoStack: Array<{ label: string; prevLayout: PCBLayout; nextLayout: PCBLayout }> = [];
  private spawnRedoStack: Array<{ label: string; prevLayout: PCBLayout; nextLayout: PCBLayout }> = [];
  private openTxLabel: string | null = null;
  private txTouched = false;

  constructor(sourceOrSession: string | PcbVrEditSession) {
    this.session =
      typeof sourceOrSession === "string"
        ? PcbVrEditSession.fromKiCadSource(sourceOrSession, { gridMm: 0.5, snapToGrid: true })
        : sourceOrSession;
  }

  getSession(): PcbVrEditSession {
    return this.session;
  }

  private buildValidationSnapshot(snap?: PcbVrEditSnapshot): SpatialValidationSnapshot {
    const cur = snap ?? this.session.getSnapshot();
    const diagnostics: SpatialDiagnosticPin3D[] = cur.drcPins.map((pin) => ({
      id: pin.id,
      severity: pin.severity,
      title: pin.title,
      detail: pin.detail,
      position: pin.position,
      entityId: pin.refDes ?? pin.netName,
      color: pin.color,
    }));
    const errorCount = diagnostics.filter((d) => d.severity === "error").length;
    const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

    return {
      version: cur.version,
      selectedEntityId: cur.selectedRefdes,
      entityCount: cur.footprints.length,
      constraintCount: cur.ratsnestSegments.length,
      diagnosticCount: cur.drcViolationCount,
      errorCount,
      warningCount,
      canUndo: cur.canUndo || this.spawnUndoStack.length > 0,
      canRedo: cur.canRedo || this.spawnRedoStack.length > 0,
      summaryText: `${cur.footprints.length} footprints · ${cur.ratsnestSegments.length} airwires (${cur.totalRatsnestLengthMm.toFixed(1)} mm) · DRC ${cur.drcViolationCount}`,
      diagnostics,
    };
  }

  listEntities(): SpatialEntity3D[] {
    const snap = this.session.getSnapshot();
    return snap.footprints.map((fp) => ({
      id: fp.refdes,
      label: fp.value ? `${fp.refdes} (${fp.value})` : fp.refdes,
      kind: fp.footprint || "footprint",
      position: fp.worldPos,
      rotationDeg: [0, fp.rotationDeg, 0],
      selected: fp.refdes === snap.selectedRefdes,
      parameters: [
        { key: "xMm", label: "X", value: Number(fp.xMm.toFixed(2)), unit: "mm", kind: "number", step: snap.gridMm },
        { key: "yMm", label: "Y", value: Number(fp.yMm.toFixed(2)), unit: "mm", kind: "number", step: snap.gridMm },
        { key: "rotationDeg", label: "Rot", value: Math.round(fp.rotationDeg), unit: "deg", kind: "number", step: 90 },
      ],
      metadata: { xMm: fp.xMm, yMm: fp.yMm, padCount: fp.padCount, scale: snap.frame.scale },
    }));
  }

  listPorts(entityId: string): SpatialPort3D[] {
    const state = this.session.getController().getState();
    const frame = this.session.getFrame();
    const zMm = frame.thicknessMm * 0.5 + 0.05;
    let idx = 1;
    return state.layout.pads
      .filter((p) => p.component === entityId)
      .map((p) => {
        const pid = String(idx++);
        return {
          entityId,
          portId: pid,
          label: p.net ? `${pid} (${p.net})` : pid,
          domain: "electrical",
          direction: "inout" as const,
          position: boardMmToVr3d(p.center[0], p.center[1], zMm, frame),
        };
      });
  }

  listConstraints(): SpatialConstraint3D[] {
    const snap = this.session.getSnapshot();
    return snap.ratsnestSegments.map((seg, idx) => ({
      id: `rat-${idx}-${seg.netName}`,
      kind: "ratsnest",
      fromWorld: seg.fromWorld,
      toWorld: seg.toWorld,
      label: seg.netName,
      lengthMetric: seg.lengthMm,
      color: "#38bdf8",
    }));
  }

  getValidationSnapshot(): SpatialValidationSnapshot {
    return this.buildValidationSnapshot();
  }

  selectEntity(entityId: string | null): SpatialValidationSnapshot {
    return this.buildValidationSnapshot(this.session.selectComponent(entityId));
  }

  beginTransaction(label: string): void {
    if (this.openTxLabel !== null) return;
    this.openTxLabel = label;
    this.txTouched = false;
    this.session.getController().beginTransaction(label);
  }

  applyTransform(entityId: string, delta: SpatialPoseDelta): SpatialValidationSnapshot {
    const controller = this.session.getController();
    const frame = this.session.getFrame();
    const snap = this.session.getSnapshot();
    const fp = snap.footprints.find((f) => f.refdes === entityId);
    if (!fp) return this.buildValidationSnapshot(snap);

    this.session.selectComponent(entityId);
    if (delta.absolutePosition) {
      const boardPt = vr3dToBoardMm(delta.absolutePosition, frame);
      controller.moveComponent(entityId, boardPt);
      this.txTouched = true;
    } else if (delta.deltaPosition) {
      const s = frame.scale > 0 ? frame.scale : 1;
      controller.moveComponent(entityId, {
        x: fp.xMm + delta.deltaPosition[0] / s,
        y: fp.yMm + delta.deltaPosition[2] / s,
      });
      this.txTouched = true;
    }

    if (delta.deltaRotationDeg && delta.deltaRotationDeg[1] !== 0) {
      controller.rotateComponent(entityId, delta.deltaRotationDeg[1]);
      this.txTouched = true;
    } else if (delta.absoluteRotationDeg) {
      const curAngle = fp.rotationDeg;
      controller.rotateComponent(entityId, delta.absoluteRotationDeg[1] - curAngle);
      this.txTouched = true;
    }

    return this.buildValidationSnapshot();
  }

  connect(_from: SpatialPortRef, _to: SpatialPortRef): SpatialSourceDiffPayload {
    return {
      changed: false,
      summary: "Interactive PCB routing is handled by PCBRouter; drag footprints to optimize ratsnest.",
      validation: this.buildValidationSnapshot(),
    };
  }

  spawnEntity(catalogItemId: string, worldPos: readonly [number, number, number]): SpatialSourceDiffPayload {
    const q = catalogItemId.trim().toLowerCase();
    const entry =
      BUILTIN_KICAD_FOOTPRINT_CATALOG.find((c) => c.footprintId.toLowerCase() === q || c.name.toLowerCase() === q) ??
      BUILTIN_KICAD_FOOTPRINT_CATALOG.find(
        (c) =>
          q.length > 0 &&
          (c.footprintId.toLowerCase().includes(q) ||
            q.includes(c.name.toLowerCase()) ||
            c.name.toLowerCase().includes(q)),
      ) ??
      BUILTIN_KICAD_FOOTPRINT_CATALOG.find((c) => c.footprintId.includes("R_0603")) ??
      BUILTIN_KICAD_FOOTPRINT_CATALOG[0];

    if (!entry) {
      return {
        changed: false,
        summary: `No matching footprint for '${catalogItemId}'.`,
        validation: this.buildValidationSnapshot(),
      };
    }

    const curSnap = this.session.getSnapshot();
    const prevLayout = this.session.getController().getLayout();
    const boardPt = vr3dToBoardMm(worldPos, curSnap.frame);
    const placed = placeFootprintInLayout(prevLayout, entry, boardPt);

    this.spawnUndoStack.push({
      label: `Place ${placed.refdes} (${entry.name})`,
      prevLayout,
      nextLayout: placed.layout,
    });
    this.spawnRedoStack = [];

    this.session = new PcbVrEditSession(placed.layout, {
      gridMm: curSnap.gridMm,
      snapToGrid: curSnap.snapToGrid,
      boardThicknessMm: curSnap.frame.thicknessMm,
    });
    this.session.selectComponent(placed.refdes);

    const validation = this.buildValidationSnapshot();
    return {
      changed: true,
      summary: `Placed ${placed.refdes} (${entry.name}) at (${boardPt.x.toFixed(1)}, ${boardPt.y.toFixed(1)}) mm`,
      nextSource: this.session.exportKiCadSource(),
      validation,
    };
  }

  setParameter(entityId: string, key: string, value: string | number | boolean): SpatialSourceDiffPayload {
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return {
        changed: false,
        summary: `Invalid numeric value for ${entityId}.${key}`,
        validation: this.buildValidationSnapshot(),
      };
    }
    const controller = this.session.getController();
    const fp = this.session.getSnapshot().footprints.find((f) => f.refdes === entityId);
    if (!fp) {
      return {
        changed: false,
        summary: `Footprint '${entityId}' not found.`,
        validation: this.buildValidationSnapshot(),
      };
    }

    this.session.selectComponent(entityId);
    if (key === "xMm") {
      controller.moveComponent(entityId, { x: num, y: fp.yMm }, undefined, { snap: false });
    } else if (key === "yMm") {
      controller.moveComponent(entityId, { x: fp.xMm, y: num }, undefined, { snap: false });
    } else if (key === "rotationDeg") {
      controller.rotateComponent(entityId, num - fp.rotationDeg);
    } else {
      return {
        changed: false,
        summary: `Unknown PCB placement parameter '${key}'.`,
        validation: this.buildValidationSnapshot(),
      };
    }

    const validation = this.buildValidationSnapshot();
    return {
      changed: true,
      summary: `Updated ${entityId}.${key} = ${num}`,
      nextSource: this.session.exportKiCadSource(),
      validation,
    };
  }

  commitTransaction(): SpatialSourceDiffPayload {
    const label = this.openTxLabel ?? "Update PCB Placement";
    const touched = this.txTouched;
    this.openTxLabel = null;
    this.txTouched = false;
    this.session.getController().commitTransaction();

    const validation = this.buildValidationSnapshot();
    if (!touched) {
      return { changed: false, summary: "No placement changes.", validation };
    }
    return {
      changed: true,
      summary: `${label} · ${validation.summaryText}`,
      nextSource: this.session.exportKiCadSource(),
      validation,
    };
  }

  rollbackTransaction(): SpatialValidationSnapshot {
    this.openTxLabel = null;
    this.txTouched = false;
    this.session.getController().rollbackTransaction();
    return this.buildValidationSnapshot();
  }

  undo(): SpatialSourceDiffPayload {
    const curSnap = this.session.getSnapshot();
    if (!curSnap.canUndo && this.spawnUndoStack.length > 0) {
      const item = this.spawnUndoStack.pop()!;
      this.spawnRedoStack.push(item);
      this.session = new PcbVrEditSession(item.prevLayout, {
        gridMm: curSnap.gridMm,
        snapToGrid: curSnap.snapToGrid,
        boardThicknessMm: curSnap.frame.thicknessMm,
      });
      return {
        changed: true,
        summary: `Undid: ${item.label}`,
        nextSource: this.session.exportKiCadSource(),
        validation: this.buildValidationSnapshot(),
      };
    }
    const snap = this.session.undo();
    return {
      changed: true,
      summary: "Undid PCB edit.",
      nextSource: this.session.exportKiCadSource(),
      validation: this.buildValidationSnapshot(snap),
    };
  }

  redo(): SpatialSourceDiffPayload {
    const curSnap = this.session.getSnapshot();
    if (!curSnap.canRedo && this.spawnRedoStack.length > 0) {
      const item = this.spawnRedoStack.pop()!;
      this.spawnUndoStack.push(item);
      this.session = new PcbVrEditSession(item.nextLayout, {
        gridMm: curSnap.gridMm,
        snapToGrid: curSnap.snapToGrid,
        boardThicknessMm: curSnap.frame.thicknessMm,
      });
      return {
        changed: true,
        summary: `Redid: ${item.label}`,
        nextSource: this.session.exportKiCadSource(),
        validation: this.buildValidationSnapshot(),
      };
    }
    const snap = this.session.redo();
    return {
      changed: true,
      summary: "Redid PCB edit.",
      nextSource: this.session.exportKiCadSource(),
      validation: this.buildValidationSnapshot(snap),
    };
  }
}

// ── Polyglot Dialect Factory ──────────────────────────────────────────────────

export interface CreateSpatialAuthoringHostParams {
  dialect: string;
  source: string;
  diagramNodes?: readonly (VrDiagramNodeLike | DiagramNode)[] | undefined;
  diagramEdges?: readonly (VrDiagramEdgeLike | DiagramEdge)[] | undefined;
  cadComponents?: readonly CadComponent[] | undefined;
  diagnostics?:
    | readonly {
        readonly severity: "error" | "warning" | "info";
        readonly line: number;
        readonly message: string;
      }[]
    | undefined;
}

/**
 * Constructs the appropriate `SpatialAuthoringHost` for any ModelScript dialect
 * (KiCad PCB, Diagram languages like Modelica/SysML/SPICE, or 3D CAD/URDF/SCAD).
 */
export function createSpatialAuthoringHostForDialect(params: CreateSpatialAuthoringHostParams): SpatialAuthoringHost {
  const normalizedDialect = (params.dialect || "modelica").toLowerCase();
  const isKiCadPcb = normalizedDialect === "kicad" && params.source.trimStart().startsWith("(kicad_pcb");

  if (isKiCadPcb) {
    try {
      return new SpatialAuthoringHost(new KiCadPcbSpatialAdapter(params.source));
    } catch {
      // Fall through to diagram/CAD adapter if partial KiCad source hasn't parsed yet
    }
  }

  const mappedDiagnostics: SpatialDiagnosticPin3D[] = (params.diagnostics ?? []).map((d, idx) => ({
    id: `diag-${idx}-${d.line}`,
    severity: d.severity,
    title: `Line ${d.line} (${d.severity.toUpperCase()})`,
    detail: d.message,
    position: [0, 0.25 + idx * 0.12, 0],
    color: d.severity === "error" ? "#ef4444" : d.severity === "warning" ? "#f59e0b" : "#3b82f6",
  }));

  if (params.diagramNodes && params.diagramNodes.length > 0) {
    return new SpatialAuthoringHost(
      new DiagramSpatialAdapter({
        languageId: normalizedDialect,
        nodes: params.diagramNodes as unknown as readonly VrDiagramNodeLike[],
        edges: (params.diagramEdges ?? []) as unknown as readonly VrDiagramEdgeLike[],
        diagnostics: mappedDiagnostics,
      }),
    );
  }

  return new SpatialAuthoringHost(
    new CadGizmoSpatialAdapter({
      languageId: normalizedDialect,
      components: (params.cadComponents ?? []).map((c) => ({
        name: c.name,
        position: c.cad?.position,
        rotation: c.cad?.rotation,
        scale: c.cad?.scale,
        shapeType: c.shapeType ?? c.sourceMetadata?.primitiveType,
      })),
      diagnostics: mappedDiagnostics,
    }),
  );
}
