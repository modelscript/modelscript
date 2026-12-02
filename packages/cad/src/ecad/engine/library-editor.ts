// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ECAD Library Editor Controllers — Interactive Footprint & Symbol Editors.
 *
 * Headless state & command controllers with undo/redo stacks and KiCad S-expression export:
 *   - `FootprintEditorController`: pad CRUD, IPC/JEDEC array presets (SOIC/QFP/QFN/BGA/PinHeader),
 *     automatic courtyard bounding-box generation, and `.kicad_mod` `(footprint ...)` export.
 *   - `SymbolEditorController`: pin CRUD, multi-unit support, body rectangles,
 *     and `.kicad_sym` `(kicad_symbol_lib ...)` export.
 */

// ── Footprint Types ──

export type FootprintPadShape = "circle" | "rect" | "oval" | "roundrect";
export type FootprintPadType = "smd" | "thru_hole" | "np_thru_hole";
export type FootprintArrayPreset = "SOIC" | "QFP" | "QFN" | "BGA" | "PinHeader";

export interface FootprintPad {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  shape: FootprintPadShape;
  type: FootprintPadType;
  drill: number;
  rotation: number;
  layer: string;
  layers: string[];
  roundrectRatio: number;
  plated: boolean;
}

export interface FootprintPadInput {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  shape?: FootprintPadShape | undefined;
  type?: FootprintPadType | undefined;
  drill?: number | undefined;
  rotation?: number | undefined;
  layer?: string | undefined;
  layers?: string[] | undefined;
  roundrectRatio?: number | undefined;
  plated?: boolean | undefined;
}

export interface FootprintSilkRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  strokeWidth: number;
}

export interface FootprintCourtyard {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface FootprintState {
  name: string;
  layer: string;
  description: string;
  pads: FootprintPad[];
  silkRects: FootprintSilkRect[];
  courtyard: FootprintCourtyard | null;
}

export interface FootprintInitOptions {
  name?: string | undefined;
  layer?: string | undefined;
  description?: string | undefined;
  pads?: FootprintPadInput[] | undefined;
  silkRects?: FootprintSilkRect[] | undefined;
  courtyard?: FootprintCourtyard | null | undefined;
}

export interface PadArrayOptions {
  count: number;
  pitchMm: number;
  padWidthMm?: number | undefined;
  padHeightMm?: number | undefined;
  bodyWidthMm?: number | undefined;
  bodyHeightMm?: number | undefined;
  drillMm?: number | undefined;
}

// ── Symbol Types ──

export type SymbolPinElectricalType =
  | "input"
  | "output"
  | "bidirectional"
  | "tri_state"
  | "passive"
  | "free"
  | "unspecified"
  | "power_in"
  | "power_out"
  | "open_collector"
  | "open_emitter"
  | "no_connect";

export type SymbolPinGraphicStyle =
  | "line"
  | "inverted"
  | "clock"
  | "inverted_clock"
  | "input_low"
  | "clock_low"
  | "output_low"
  | "edge_clock_high"
  | "non_logic";

export interface SymbolPin {
  number: string;
  name: string;
  x: number;
  y: number;
  length: number;
  orientation: number;
  electricalType: SymbolPinElectricalType;
  graphicStyle: SymbolPinGraphicStyle;
  unit: number;
}

export interface SymbolPinInput {
  number: string;
  name: string;
  x: number;
  y: number;
  length?: number | undefined;
  orientation?: number | undefined;
  electricalType?: SymbolPinElectricalType | undefined;
  graphicStyle?: SymbolPinGraphicStyle | undefined;
  unit?: number | undefined;
}

export interface SymbolBodyRect {
  x: number;
  y: number;
  width: number;
  height: number;
  unit: number;
  fill: "none" | "outline" | "background";
  strokeWidth: number;
}

export interface SymbolBodyRectInput {
  x: number;
  y: number;
  width: number;
  height: number;
  unit?: number | undefined;
  fill?: "none" | "outline" | "background" | undefined;
  strokeWidth?: number | undefined;
}

export interface SymbolState {
  libId: string;
  referencePrefix: string;
  value: string;
  description: string;
  unitCount: number;
  pins: SymbolPin[];
  bodyRects: SymbolBodyRect[];
}

export interface SymbolInitOptions {
  libId?: string | undefined;
  referencePrefix?: string | undefined;
  value?: string | undefined;
  description?: string | undefined;
  unitCount?: number | undefined;
  pins?: SymbolPinInput[] | undefined;
  bodyRects?: SymbolBodyRectInput[] | undefined;
}

// ── Footprint Editor Controller ──

const JEDEC_BGA_ROWS = "ABCDEFGHJKLMNPRTUVWY";

/**
 * Interactive Footprint Editor controller with undo/redo, parametric pad arrays,
 * courtyard auto-generation, and KiCad `.kicad_mod` export.
 */
export class FootprintEditorController {
  private state: FootprintState;
  private undoStack: FootprintState[] = [];
  private redoStack: FootprintState[] = [];

  constructor(init: FootprintInitOptions = {}) {
    const layer = init.layer ?? "F.Cu";
    this.state = {
      name: init.name ?? "CustomFootprint",
      layer,
      description: init.description ?? "",
      pads: (init.pads ?? []).map((p) => normalizePad(p, layer)),
      silkRects: (init.silkRects ?? []).map((r) => ({ ...r })),
      courtyard: init.courtyard ? { ...init.courtyard } : null,
    };
  }

  /** Return a deep clone of the current footprint definition. */
  getState(): FootprintState {
    return cloneFootprintState(this.state);
  }

  /** Update footprint name. */
  setName(name: string): void {
    this.pushUndo();
    this.state.name = name;
  }

  /** Update footprint description. */
  setDescription(description: string): void {
    this.pushUndo();
    this.state.description = description;
  }

  /** Update default footprint layer. */
  setLayer(layer: string): void {
    this.pushUndo();
    this.state.layer = layer;
  }

  /** Add a pad to the footprint. */
  addPad(pad: FootprintPadInput): FootprintPad {
    this.pushUndo();
    const normalized = normalizePad(pad, this.state.layer);
    this.state.pads.push(normalized);
    return clonePad(normalized);
  }

  /** Update an existing pad by name. Returns `true` if at least one pad matched. */
  updatePad(name: string, patch: Partial<FootprintPadInput>): boolean {
    const indices: number[] = [];
    for (let i = 0; i < this.state.pads.length; i++) {
      if (this.state.pads[i]!.name === name) indices.push(i);
    }
    if (indices.length === 0) return false;

    this.pushUndo();
    for (const idx of indices) {
      const cur = this.state.pads[idx]!;
      const merged: FootprintPadInput = {
        name: patch.name ?? cur.name,
        x: patch.x ?? cur.x,
        y: patch.y ?? cur.y,
        width: patch.width ?? cur.width,
        height: patch.height ?? cur.height,
        shape: patch.shape ?? cur.shape,
        type: patch.type ?? cur.type,
        drill: patch.drill ?? cur.drill,
        rotation: patch.rotation ?? cur.rotation,
        layer: patch.layer ?? cur.layer,
        layers: patch.layers ?? cur.layers,
        roundrectRatio: patch.roundrectRatio ?? cur.roundrectRatio,
        plated: patch.plated ?? cur.plated,
      };
      this.state.pads[idx] = normalizePad(merged, this.state.layer);
    }
    return true;
  }

  /** Remove all pads matching `name`. Returns `true` if any pad was removed. */
  removePad(name: string): boolean {
    const next = this.state.pads.filter((p) => p.name !== name);
    if (next.length === this.state.pads.length) return false;
    this.pushUndo();
    this.state.pads = next;
    return true;
  }

  /** Add a silkscreen rectangle to the footprint. */
  addSilkRect(rect: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    strokeWidth?: number | undefined;
  }): void {
    this.pushUndo();
    this.state.silkRects.push({
      minX: Math.min(rect.minX, rect.maxX),
      minY: Math.min(rect.minY, rect.maxY),
      maxX: Math.max(rect.minX, rect.maxX),
      maxY: Math.max(rect.minY, rect.maxY),
      strokeWidth: rect.strokeWidth ?? 0.12,
    });
  }

  /**
   * Generate a parametric pad array for standard IC/connector package presets.
   */
  generatePadArray(preset: FootprintArrayPreset, opts: PadArrayOptions): FootprintPad[] {
    if (opts.count <= 0 || !(opts.pitchMm > 0)) {
      throw new Error("Pad array count and pitchMm must be positive");
    }

    this.pushUndo();
    const generated: FootprintPad[] = [];
    const silkRects: FootprintSilkRect[] = [];
    const pitch = opts.pitchMm;
    const count = Math.floor(opts.count);
    const layer = this.state.layer;

    switch (preset) {
      case "SOIC": {
        const half = Math.ceil(count / 2);
        const padW = opts.padWidthMm ?? 1.5;
        const padH = opts.padHeightMm ?? Math.min(0.6, roundMm(pitch * 0.55));
        const bodyW = opts.bodyWidthMm ?? 3.9;
        const bodyH = opts.bodyHeightMm ?? Math.max(half * pitch, (half - 1) * pitch + padH + 0.6);
        const colSpan = bodyW + padW * 0.9;
        const xLeft = roundMm(-colSpan / 2);
        const xRight = roundMm(colSpan / 2);
        const y0 = -((half - 1) * pitch) / 2;

        // Left column: pins 1..half (top to bottom)
        for (let i = 0; i < half; i++) {
          generated.push(
            normalizePad(
              {
                name: String(i + 1),
                x: xLeft,
                y: roundMm(y0 + i * pitch),
                width: padW,
                height: padH,
                shape: i === 0 ? "rect" : "roundrect",
                type: "smd",
              },
              layer,
            ),
          );
        }
        // Right column: pins half+1..count (bottom to top)
        const rightCount = count - half;
        for (let i = 0; i < rightCount; i++) {
          generated.push(
            normalizePad(
              {
                name: String(half + 1 + i),
                x: xRight,
                y: roundMm(y0 + (half - 1 - i) * pitch),
                width: padW,
                height: padH,
                shape: "roundrect",
                type: "smd",
              },
              layer,
            ),
          );
        }
        silkRects.push({
          minX: roundMm(-bodyW / 2),
          minY: roundMm(-bodyH / 2),
          maxX: roundMm(bodyW / 2),
          maxY: roundMm(bodyH / 2),
          strokeWidth: 0.12,
        });
        break;
      }

      case "QFP":
      case "QFN": {
        const isQfn = preset === "QFN";
        const perSide = Math.max(1, Math.ceil(count / 4));
        const padW = opts.padWidthMm ?? (isQfn ? 0.8 : 1.5);
        const padH = opts.padHeightMm ?? Math.min(isQfn ? 0.35 : 0.45, roundMm(pitch * 0.58));
        const minSpan = (perSide - 1) * pitch + pitch * 2;
        const bodyW = opts.bodyWidthMm ?? Math.max(isQfn ? 3.0 : 5.0, roundMm(minSpan));
        const bodyH = opts.bodyHeightMm ?? bodyW;
        const offsetX = roundMm(bodyW / 2 + (isQfn ? 0 : padW * 0.45));
        const offsetY = roundMm(bodyH / 2 + (isQfn ? 0 : padW * 0.45));
        const startOffset = -((perSide - 1) * pitch) / 2;

        let pinNum = 1;
        // Left side (top -> bottom)
        for (let i = 0; i < perSide && pinNum <= count; i++, pinNum++) {
          generated.push(
            normalizePad(
              {
                name: String(pinNum),
                x: -offsetX,
                y: roundMm(startOffset + i * pitch),
                width: padW,
                height: padH,
                shape: "roundrect",
                type: "smd",
              },
              layer,
            ),
          );
        }
        // Bottom side (left -> right)
        for (let i = 0; i < perSide && pinNum <= count; i++, pinNum++) {
          generated.push(
            normalizePad(
              {
                name: String(pinNum),
                x: roundMm(startOffset + i * pitch),
                y: offsetY,
                width: padH,
                height: padW,
                shape: "roundrect",
                type: "smd",
              },
              layer,
            ),
          );
        }
        // Right side (bottom -> top)
        for (let i = 0; i < perSide && pinNum <= count; i++, pinNum++) {
          generated.push(
            normalizePad(
              {
                name: String(pinNum),
                x: offsetX,
                y: roundMm(-startOffset - i * pitch),
                width: padW,
                height: padH,
                shape: "roundrect",
                type: "smd",
              },
              layer,
            ),
          );
        }
        // Top side (right -> left)
        for (let i = 0; i < perSide && pinNum <= count; i++, pinNum++) {
          generated.push(
            normalizePad(
              {
                name: String(pinNum),
                x: roundMm(-startOffset - i * pitch),
                y: -offsetY,
                width: padH,
                height: padW,
                shape: "roundrect",
                type: "smd",
              },
              layer,
            ),
          );
        }

        silkRects.push({
          minX: roundMm(-bodyW / 2),
          minY: roundMm(-bodyH / 2),
          maxX: roundMm(bodyW / 2),
          maxY: roundMm(bodyH / 2),
          strokeWidth: 0.12,
        });
        break;
      }

      case "BGA": {
        const cols = Math.ceil(Math.sqrt(count));
        const rows = Math.ceil(count / cols);
        const padSize = opts.padWidthMm ?? Math.min(0.5, roundMm(pitch * 0.55));
        const padH = opts.padHeightMm ?? padSize;
        const bodyW = opts.bodyWidthMm ?? roundMm(cols * pitch + 0.8);
        const bodyH = opts.bodyHeightMm ?? roundMm(rows * pitch + 0.8);

        let placed = 0;
        for (let r = 0; r < rows && placed < count; r++) {
          const rowName = bgaRowLabel(r);
          const y = roundMm((r - (rows - 1) / 2) * pitch);
          for (let c = 0; c < cols && placed < count; c++) {
            const x = roundMm((c - (cols - 1) / 2) * pitch);
            generated.push(
              normalizePad(
                {
                  name: `${rowName}${c + 1}`,
                  x,
                  y,
                  width: padSize,
                  height: padH,
                  shape: "circle",
                  type: "smd",
                },
                layer,
              ),
            );
            placed++;
          }
        }
        silkRects.push({
          minX: roundMm(-bodyW / 2),
          minY: roundMm(-bodyH / 2),
          maxX: roundMm(bodyW / 2),
          maxY: roundMm(bodyH / 2),
          strokeWidth: 0.12,
        });
        break;
      }

      case "PinHeader": {
        const drill = opts.drillMm ?? 1.0;
        const padW = opts.padWidthMm ?? Math.max(drill + 0.7, 1.7);
        const padH = opts.padHeightMm ?? padW;
        const bodyW = opts.bodyWidthMm ?? roundMm(count * pitch);
        const bodyH = opts.bodyHeightMm ?? roundMm(Math.max(2.54, padH + 0.6));
        const x0 = -((count - 1) * pitch) / 2;

        for (let i = 0; i < count; i++) {
          generated.push(
            normalizePad(
              {
                name: String(i + 1),
                x: roundMm(x0 + i * pitch),
                y: 0,
                width: padW,
                height: padH,
                shape: i === 0 ? "rect" : "circle",
                type: "thru_hole",
                drill,
                layers: ["*.Cu", "*.Mask"],
              },
              "*.Cu",
            ),
          );
        }
        silkRects.push({
          minX: roundMm(-bodyW / 2),
          minY: roundMm(-bodyH / 2),
          maxX: roundMm(bodyW / 2),
          maxY: roundMm(bodyH / 2),
          strokeWidth: 0.12,
        });
        break;
      }
    }

    this.state.pads = generated;
    this.state.silkRects = silkRects;
    return generated.map(clonePad);
  }

  /**
   * Compute and store a courtyard bounding rectangle enclosing all pads and silkscreen geometry
   * expanded outward by `marginMm`.
   */
  autoGenerateCourtyard(marginMm = 0.25): FootprintCourtyard {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const pad of this.state.pads) {
      const halfW = pad.width / 2;
      const halfH = pad.height / 2;
      if (pad.x - halfW < minX) minX = pad.x - halfW;
      if (pad.x + halfW > maxX) maxX = pad.x + halfW;
      if (pad.y - halfH < minY) minY = pad.y - halfH;
      if (pad.y + halfH > maxY) maxY = pad.y + halfH;
    }

    for (const rect of this.state.silkRects) {
      if (rect.minX < minX) minX = rect.minX;
      if (rect.maxX > maxX) maxX = rect.maxX;
      if (rect.minY < minY) minY = rect.minY;
      if (rect.maxY > maxY) maxY = rect.maxY;
    }

    if (!Number.isFinite(minX)) {
      minX = -1;
      minY = -1;
      maxX = 1;
      maxY = 1;
    }

    const courtyard: FootprintCourtyard = {
      minX: roundMm(minX - marginMm),
      minY: roundMm(minY - marginMm),
      maxX: roundMm(maxX + marginMm),
      maxY: roundMm(maxY + marginMm),
    };

    this.pushUndo();
    this.state.courtyard = courtyard;
    return { ...courtyard };
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(cloneFootprintState(this.state));
    this.state = prev;
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(cloneFootprintState(this.state));
    this.state = next;
    return true;
  }

  /**
   * Export the footprint to a valid KiCad `.kicad_mod` S-expression string.
   */
  exportToKiCadMod(): string {
    const lines: string[] = [];
    const kicadLayer = toKiCadCopperLayer(this.state.layer);
    const silkLayer = kicadLayer === "B.Cu" ? "B.SilkS" : "F.SilkS";
    const crtydLayer = kicadLayer === "B.Cu" ? "B.CrtYd" : "F.CrtYd";
    const fabLayer = kicadLayer === "B.Cu" ? "B.Fab" : "F.Fab";

    lines.push(`(footprint "${escapeSexp(this.state.name)}"`);
    lines.push(`  (version 20240108)`);
    lines.push(`  (generator "modelscript")`);
    lines.push(`  (layer "${escapeSexp(kicadLayer)}")`);
    if (this.state.description.length > 0) {
      lines.push(`  (descr "${escapeSexp(this.state.description)}")`);
    }

    const refY = this.state.courtyard ? roundMm(this.state.courtyard.minY - 1.0) : -3;
    const valY = this.state.courtyard ? roundMm(this.state.courtyard.maxY + 1.0) : 3;
    lines.push(
      `  (property "Reference" "REF**" (at 0 ${fmtNum(refY)} 0) (layer "${silkLayer}") (effects (font (size 1 1) (thickness 0.15))))`,
    );
    lines.push(
      `  (property "Value" "${escapeSexp(this.state.name)}" (at 0 ${fmtNum(valY)} 0) (layer "${fabLayer}") (effects (font (size 1 1) (thickness 0.15))))`,
    );

    for (const rect of this.state.silkRects) {
      lines.push(
        `  (fp_rect (start ${fmtNum(rect.minX)} ${fmtNum(rect.minY)}) (end ${fmtNum(rect.maxX)} ${fmtNum(rect.maxY)}) (stroke (width ${fmtNum(rect.strokeWidth)}) (type solid)) (fill none) (layer "${silkLayer}"))`,
      );
    }

    if (this.state.courtyard) {
      const c = this.state.courtyard;
      lines.push(
        `  (fp_rect (start ${fmtNum(c.minX)} ${fmtNum(c.minY)}) (end ${fmtNum(c.maxX)} ${fmtNum(c.maxY)}) (stroke (width 0.05) (type solid)) (fill none) (layer "${crtydLayer}"))`,
      );
    }

    for (const pad of this.state.pads) {
      const rotStr = pad.rotation !== 0 ? ` ${fmtNum(pad.rotation)}` : "";
      const layersStr = pad.layers.map((l) => `"${escapeSexp(l)}"`).join(" ");
      const parts: string[] = [
        `  (pad "${escapeSexp(pad.name)}" ${pad.type} ${pad.shape}`,
        `(at ${fmtNum(pad.x)} ${fmtNum(pad.y)}${rotStr})`,
        `(size ${fmtNum(pad.width)} ${fmtNum(pad.height)})`,
      ];
      if (pad.drill > 0) {
        parts.push(`(drill ${fmtNum(pad.drill)})`);
      }
      parts.push(`(layers ${layersStr})`);
      if (pad.shape === "roundrect") {
        parts.push(`(roundrect_rratio ${fmtNum(pad.roundrectRatio)})`);
      }
      lines.push(`${parts.join(" ")})`);
    }

    lines.push(`)`);
    return lines.join("\n");
  }

  private pushUndo(): void {
    this.undoStack.push(cloneFootprintState(this.state));
    this.redoStack = [];
  }
}

// ── Symbol Editor Controller ──

/**
 * Interactive Schematic Symbol Editor controller with multi-unit support,
 * undo/redo history, and KiCad `.kicad_sym` export.
 */
export class SymbolEditorController {
  private state: SymbolState;
  private undoStack: SymbolState[] = [];
  private redoStack: SymbolState[] = [];

  constructor(init: SymbolInitOptions = {}) {
    const unitCount = Math.max(1, Math.floor(init.unitCount ?? 1));
    const libId = init.libId ?? "CustomSymbol";
    this.state = {
      libId,
      referencePrefix: init.referencePrefix ?? "U",
      value: init.value ?? libId,
      description: init.description ?? "",
      unitCount,
      pins: (init.pins ?? []).map((p) => normalizePin(p)),
      bodyRects: (init.bodyRects ?? []).map((r) => normalizeBodyRect(r)),
    };
  }

  /** Return a deep clone of the current symbol state. */
  getState(): SymbolState {
    return cloneSymbolState(this.state);
  }

  /** Set number of units (`>= 1`). */
  setUnitCount(units: number): void {
    const nextUnits = Math.max(1, Math.floor(units));
    if (nextUnits === this.state.unitCount) return;
    this.pushUndo();
    this.state.unitCount = nextUnits;
    for (const pin of this.state.pins) {
      if (pin.unit > nextUnits) pin.unit = nextUnits;
    }
    for (const rect of this.state.bodyRects) {
      if (rect.unit > nextUnits) rect.unit = nextUnits;
    }
  }

  /** Add a pin to the symbol. */
  addPin(pin: SymbolPinInput): SymbolPin {
    this.pushUndo();
    const normalized = normalizePin(pin);
    if (normalized.unit > this.state.unitCount) {
      this.state.unitCount = normalized.unit;
    }
    this.state.pins.push(normalized);
    return { ...normalized };
  }

  /** Update an existing pin by pin number. Returns `true` if matched. */
  updatePin(number: string, patch: Partial<SymbolPinInput>): boolean {
    const idx = this.state.pins.findIndex((p) => p.number === number);
    if (idx === -1) return false;

    this.pushUndo();
    const cur = this.state.pins[idx]!;
    const updated = normalizePin({
      number: patch.number ?? cur.number,
      name: patch.name ?? cur.name,
      x: patch.x ?? cur.x,
      y: patch.y ?? cur.y,
      length: patch.length ?? cur.length,
      orientation: patch.orientation ?? cur.orientation,
      electricalType: patch.electricalType ?? cur.electricalType,
      graphicStyle: patch.graphicStyle ?? cur.graphicStyle,
      unit: patch.unit ?? cur.unit,
    });
    if (updated.unit > this.state.unitCount) {
      this.state.unitCount = updated.unit;
    }
    this.state.pins[idx] = updated;
    return true;
  }

  /** Remove all pins matching `number`. Returns `true` if any pin was removed. */
  removePin(number: string): boolean {
    const next = this.state.pins.filter((p) => p.number !== number);
    if (next.length === this.state.pins.length) return false;
    this.pushUndo();
    this.state.pins = next;
    return true;
  }

  /** Add a graphical body rectangle to the symbol. */
  addBodyRect(rect: SymbolBodyRectInput): SymbolBodyRect {
    this.pushUndo();
    const normalized = normalizeBodyRect(rect);
    if (normalized.unit > this.state.unitCount) {
      this.state.unitCount = normalized.unit;
    }
    this.state.bodyRects.push(normalized);
    return { ...normalized };
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(cloneSymbolState(this.state));
    this.state = prev;
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(cloneSymbolState(this.state));
    this.state = next;
    return true;
  }

  /**
   * Export the symbol to a valid KiCad `.kicad_sym` `(kicad_symbol_lib ...)` S-expression.
   */
  exportToKiCadSym(): string {
    const lines: string[] = [];
    const libId = this.state.libId;

    lines.push(`(kicad_symbol_lib`);
    lines.push(`  (version 20231120)`);
    lines.push(`  (generator "modelscript")`);
    lines.push(`  (symbol "${escapeSexp(libId)}"`);
    lines.push(`    (in_bom yes)`);
    lines.push(`    (on_board yes)`);
    lines.push(
      `    (property "Reference" "${escapeSexp(this.state.referencePrefix)}" (at 0 5.08 0) (effects (font (size 1.27 1.27))))`,
    );
    lines.push(
      `    (property "Value" "${escapeSexp(this.state.value)}" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))`,
    );
    if (this.state.description.length > 0) {
      lines.push(
        `    (property "Description" "${escapeSexp(this.state.description)}" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))`,
      );
    }

    // Shared unit 0 graphics
    const sharedRects = this.state.bodyRects.filter((r) => r.unit === 0);
    if (sharedRects.length > 0) {
      lines.push(`    (symbol "${escapeSexp(libId)}_0_1"`);
      for (const rect of sharedRects) {
        lines.push(formatSymRect(rect, "      "));
      }
      lines.push(`    )`);
    }

    // Per-unit graphics and pins (units 1..unitCount)
    for (let u = 1; u <= this.state.unitCount; u++) {
      const unitRects = this.state.bodyRects.filter((r) => r.unit === u);
      const unitPins = this.state.pins.filter((p) => p.unit === u);
      lines.push(`    (symbol "${escapeSexp(libId)}_${u}_1"`);
      for (const rect of unitRects) {
        lines.push(formatSymRect(rect, "      "));
      }
      for (const pin of unitPins) {
        lines.push(
          `      (pin ${pin.electricalType} ${pin.graphicStyle} (at ${fmtNum(pin.x)} ${fmtNum(pin.y)} ${fmtNum(pin.orientation)}) (length ${fmtNum(pin.length)}) (name "${escapeSexp(pin.name)}" (effects (font (size 1.27 1.27)))) (number "${escapeSexp(pin.number)}" (effects (font (size 1.27 1.27)))))`,
        );
      }
      lines.push(`    )`);
    }

    lines.push(`  )`);
    lines.push(`)`);
    return lines.join("\n");
  }

  private pushUndo(): void {
    this.undoStack.push(cloneSymbolState(this.state));
    this.redoStack = [];
  }
}

// ── Helpers ──

function normalizePad(input: FootprintPadInput, defaultLayer: string): FootprintPad {
  const drill = input.drill ?? 0;
  const plated = input.plated ?? true;
  const type: FootprintPadType = input.type ?? (drill > 0 ? (plated ? "thru_hole" : "np_thru_hole") : "smd");
  const layer = type === "smd" ? toKiCadCopperLayer(input.layer ?? defaultLayer) : "*.Cu";
  const defaultLayers =
    type === "smd"
      ? layer === "B.Cu"
        ? ["B.Cu", "B.Paste", "B.Mask"]
        : ["F.Cu", "F.Paste", "F.Mask"]
      : plated
        ? ["*.Cu", "*.Mask"]
        : ["*.Cu", "*.Mask"];
  return {
    name: input.name,
    x: input.x,
    y: input.y,
    width: input.width,
    height: input.height,
    shape: input.shape ?? "roundrect",
    type,
    drill,
    rotation: input.rotation ?? 0,
    layer,
    layers: input.layers ? [...input.layers] : defaultLayers,
    roundrectRatio: input.roundrectRatio ?? 0.25,
    plated,
  };
}

function clonePad(pad: FootprintPad): FootprintPad {
  return { ...pad, layers: [...pad.layers] };
}

function cloneFootprintState(state: FootprintState): FootprintState {
  return {
    name: state.name,
    layer: state.layer,
    description: state.description,
    pads: state.pads.map(clonePad),
    silkRects: state.silkRects.map((r) => ({ ...r })),
    courtyard: state.courtyard ? { ...state.courtyard } : null,
  };
}

function normalizePin(input: SymbolPinInput): SymbolPin {
  return {
    number: input.number,
    name: input.name,
    x: input.x,
    y: input.y,
    length: input.length ?? 2.54,
    orientation: input.orientation ?? 0,
    electricalType: input.electricalType ?? "passive",
    graphicStyle: input.graphicStyle ?? "line",
    unit: Math.max(1, Math.floor(input.unit ?? 1)),
  };
}

function normalizeBodyRect(input: SymbolBodyRectInput): SymbolBodyRect {
  return {
    x: input.x,
    y: input.y,
    width: input.width,
    height: input.height,
    unit: Math.max(0, Math.floor(input.unit ?? 0)),
    fill: input.fill ?? "background",
    strokeWidth: input.strokeWidth ?? 0.254,
  };
}

function cloneSymbolState(state: SymbolState): SymbolState {
  return {
    libId: state.libId,
    referencePrefix: state.referencePrefix,
    value: state.value,
    description: state.description,
    unitCount: state.unitCount,
    pins: state.pins.map((p) => ({ ...p })),
    bodyRects: state.bodyRects.map((r) => ({ ...r })),
  };
}

function formatSymRect(rect: SymbolBodyRect, indent: string): string {
  const x2 = roundMm(rect.x + rect.width);
  const y2 = roundMm(rect.y + rect.height);
  return `${indent}(rectangle (start ${fmtNum(rect.x)} ${fmtNum(rect.y)}) (end ${fmtNum(x2)} ${fmtNum(y2)}) (stroke (width ${fmtNum(rect.strokeWidth)}) (type default)) (fill (type ${rect.fill})))`;
}

function toKiCadCopperLayer(layer: string): string {
  if (layer === "BottomCopper" || layer === "B.Cu") return "B.Cu";
  if (layer === "TopCopper" || layer === "F.Cu") return "F.Cu";
  return layer;
}

function bgaRowLabel(index: number): string {
  const base = JEDEC_BGA_ROWS.length;
  if (index < base) return JEDEC_BGA_ROWS[index]!;
  const hi = Math.floor(index / base) - 1;
  const lo = index % base;
  return `${JEDEC_BGA_ROWS[hi]!}${JEDEC_BGA_ROWS[lo]!}`;
}

function roundMm(val: number): number {
  return Math.round(val * 1e4) / 1e4;
}

function fmtNum(val: number): string {
  const rounded = roundMm(val);
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function escapeSexp(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
