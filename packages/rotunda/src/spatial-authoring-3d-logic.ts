// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Headless Layout, Hit-Testing & Engineering Parameter Stepping for
 * `VrSpatialAuthoringPanel3D` (Pure-3D Stereo-Native VR Authoring Wing & Diff Card).
 */

import type {
  SpatialAuthoringHost,
  SpatialHostState,
  SpatialParameterSpec,
  SpatialSourceDiffPayload,
} from "./spatial-authoring.js";

export const VR_AUTHORING_CANVAS_W = 1024;
export const VR_AUTHORING_CANVAS_H = 640;
export const VR_DIFF_CANVAS_W = 768;
export const VR_DIFF_CANVAS_H = 220;

export interface VrPanelRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type VrAuthoringHitAction =
  | { readonly kind: "select-prev" }
  | { readonly kind: "select-next" }
  | { readonly kind: "nudge"; readonly dx: number; readonly dy: number; readonly dz: number }
  | { readonly kind: "rotate"; readonly deltaDeg: number }
  | { readonly kind: "step-param"; readonly key: string; readonly direction: -1 | 1 }
  | { readonly kind: "focus-next-fault" }
  | { readonly kind: "capture-pattern" }
  | { readonly kind: "stamp-pattern" }
  | { readonly kind: "undo" }
  | { readonly kind: "redo" };

export interface VrAuthoringHitZone {
  readonly id: string;
  readonly label: string;
  readonly rect: VrPanelRect;
  readonly action: VrAuthoringHitAction;
  readonly disabled?: boolean | undefined;
  readonly accent?: string | undefined;
}

export type VrDiffCardHitAction = "accept" | "revert";

export const VR_DIFF_CARD_ACCEPT_RECT: VrPanelRect = { x: 0.56, y: 0.64, w: 0.19, h: 0.24 };
export const VR_DIFF_CARD_REVERT_RECT: VrPanelRect = { x: 0.77, y: 0.64, w: 0.19, h: 0.24 };

/**
 * Steps a parameter spec by one engineering detent without requiring a keyboard in VR.
 */
export function stepEngineeringParameterValue(
  spec: SpatialParameterSpec,
  direction: -1 | 1,
): string | number | boolean {
  if (spec.kind === "boolean" || typeof spec.value === "boolean") {
    return !spec.value;
  }

  if (spec.options && spec.options.length > 0) {
    const idx = spec.options.indexOf(String(spec.value));
    const cur = idx >= 0 ? idx : 0;
    const nextIdx = (cur + direction + spec.options.length) % spec.options.length;
    return spec.options[nextIdx] ?? String(spec.value);
  }

  if (spec.kind === "number" || typeof spec.value === "number") {
    const num = Number(spec.value);
    const safe = Number.isFinite(num) ? num : 0;
    let step = spec.step;
    if (step === undefined || !Number.isFinite(step) || step <= 0) {
      if (spec.unit === "deg") {
        step = 90;
      } else {
        const mag = Math.abs(safe);
        if (mag === 0) step = 1;
        else {
          const exp = Math.floor(Math.log10(mag));
          step = Math.pow(10, Math.max(-3, exp - 1));
        }
      }
    }
    const raw = safe + direction * step;
    const rounded = Math.round(raw * 1e6) / 1e6;
    if (spec.unit === "deg") {
      return ((rounded % 360) + 360) % 360;
    }
    return rounded;
  }

  return spec.value;
}

function pointInRect(nx: number, nyTopLeft: number, rect: VrPanelRect): boolean {
  return nx >= rect.x && nx <= rect.x + rect.w && nyTopLeft >= rect.y && nyTopLeft <= rect.y + rect.h;
}

/**
 * Computes normalized `[0..1]` clickable zones for the 3D Spatial Authoring Panel
 * strictly gated by the active adapter's capabilities.
 */
export function computeVrAuthoringHitZones(state: SpatialHostState, nudgeStep?: number): VrAuthoringHitZone[] {
  const zones: VrAuthoringHitZone[] = [];
  const caps = state.capabilities;
  const hasEntities = state.entities.length > 0;
  const selected = state.entities.find((e) => e.id === state.validation.selectedEntityId) ?? null;

  // Entity Prev / Next bar (row y = 0.16..0.24)
  zones.push(
    {
      id: "entity-prev",
      label: "◀",
      rect: { x: 0.04, y: 0.165, w: 0.09, h: 0.075 },
      action: { kind: "select-prev" },
      disabled: state.entities.length <= 1,
    },
    {
      id: "entity-next",
      label: "▶",
      rect: { x: 0.87, y: 0.165, w: 0.09, h: 0.075 },
      action: { kind: "select-next" },
      disabled: state.entities.length <= 1,
    },
  );

  // Move & Rotate controls (row y = 0.27..0.37)
  const step = nudgeStep ?? (state.languageId === "kicad" ? 0.25 : 0.15);
  let cursorX = 0.04;
  if (selected && caps.move !== "none" && caps.move !== "joint-axis") {
    const btns: Array<{ id: string; label: string; dx: number; dy: number; dz: number }> = [
      { id: "nudge-xm", label: "−X", dx: -step, dy: 0, dz: 0 },
      { id: "nudge-xp", label: "+X", dx: step, dy: 0, dz: 0 },
      { id: "nudge-zm", label: "−Z", dx: 0, dy: 0, dz: -step },
      { id: "nudge-zp", label: "+Z", dx: 0, dy: 0, dz: step },
    ];
    for (const b of btns) {
      zones.push({
        id: b.id,
        label: b.label,
        rect: { x: cursorX, y: 0.275, w: 0.105, h: 0.085 },
        action: { kind: "nudge", dx: b.dx, dy: b.dy, dz: b.dz },
      });
      cursorX += 0.115;
    }
  }
  if (selected && (caps.move === "free-3d" || caps.move === "joint-axis")) {
    for (const b of [
      { id: "nudge-ym", label: "−Y", dy: -step },
      { id: "nudge-yp", label: "+Y", dy: step },
    ] as const) {
      zones.push({
        id: b.id,
        label: b.label,
        rect: { x: cursorX, y: 0.275, w: 0.105, h: 0.085 },
        action: { kind: "nudge", dx: 0, dy: b.dy, dz: 0 },
      });
      cursorX += 0.115;
    }
  }
  if (selected && caps.rotate !== "none") {
    const rotDeg = caps.rotate === "step-90" ? 90 : 45;
    zones.push({
      id: "rotate-cw",
      label: `↻ ${rotDeg}°`,
      rect: { x: Math.max(cursorX, 0.75), y: 0.275, w: 0.21, h: 0.085 },
      action: { kind: "rotate", deltaDeg: rotDeg },
      accent: "#38bdf8",
    });
  }

  // Up to 3 inline engineering parameter steppers (rows y = 0.40, 0.495, 0.59)
  if (caps.editParameters && selected?.parameters && selected.parameters.length > 0) {
    const params = selected.parameters.slice(0, 3);
    params.forEach((p, idx) => {
      const rowY = 0.4 + idx * 0.095;
      zones.push(
        {
          id: `param-dec-${p.key}`,
          label: "−",
          rect: { x: 0.72, y: rowY, w: 0.11, h: 0.075 },
          action: { kind: "step-param", key: p.key, direction: -1 },
        },
        {
          id: `param-inc-${p.key}`,
          label: "+",
          rect: { x: 0.85, y: rowY, w: 0.11, h: 0.075 },
          action: { kind: "step-param", key: p.key, direction: 1 },
          accent: "#38bdf8",
        },
      );
    });
  }

  // Diagnostic Spotlight row (y = 0.705..0.785)
  if (hasEntities && state.validation.diagnosticCount > 0) {
    zones.push({
      id: "focus-next-fault",
      label: "Next Fault",
      rect: { x: 0.7, y: 0.705, w: 0.26, h: 0.08 },
      action: { kind: "focus-next-fault" },
      accent: "#f59e0b",
    });
  }

  // Footer Undo / Redo + Copy / Stamp Pattern row (y = 0.86..0.95)
  zones.push(
    {
      id: "undo",
      label: "Undo",
      rect: { x: 0.04, y: 0.86, w: 0.19, h: 0.09 },
      action: { kind: "undo" },
      disabled: !state.validation.canUndo,
    },
    {
      id: "redo",
      label: "Redo",
      rect: { x: 0.25, y: 0.86, w: 0.19, h: 0.09 },
      action: { kind: "redo" },
      disabled: !state.validation.canRedo,
    },
    {
      id: "capture-pattern",
      label: "Copy",
      rect: { x: 0.5, y: 0.86, w: 0.21, h: 0.09 },
      action: { kind: "capture-pattern" },
      disabled: !caps.instantiateFromLibrary || !selected,
    },
    {
      id: "stamp-pattern",
      label: "Stamp",
      rect: { x: 0.73, y: 0.86, w: 0.23, h: 0.09 },
      action: { kind: "stamp-pattern" },
      disabled: !caps.instantiateFromLibrary || !state.capturedPatternLabel,
      accent: "#38bdf8",
    },
  );

  return zones;
}

/**
 * Hit-tests Three.js surface UV coordinates `(uvX, uvY)` against the enabled hit zones.
 */
export function hitTestVrAuthoringPanel(
  uvX: number,
  uvY: number,
  state: SpatialHostState,
  nudgeStep?: number,
): VrAuthoringHitZone | null {
  if (!Number.isFinite(uvX) || !Number.isFinite(uvY)) return null;
  const nx = Math.max(0, Math.min(1, uvX));
  const ny = Math.max(0, Math.min(1, 1 - uvY));
  const zones = computeVrAuthoringHitZones(state, nudgeStep);
  for (const zone of zones) {
    if (!zone.disabled && pointInRect(nx, ny, zone.rect)) {
      return zone;
    }
  }
  return null;
}

/**
 * Executes a panel hit action against a `SpatialAuthoringHost`.
 */
export function executeVrAuthoringHit(
  zone: VrAuthoringHitZone,
  host: SpatialAuthoringHost,
): SpatialSourceDiffPayload | null {
  if (zone.disabled) return null;
  const state = host.getState();

  switch (zone.action.kind) {
    case "select-prev":
    case "select-next": {
      if (state.entities.length === 0) return null;
      const curIdx = state.entities.findIndex((e) => e.id === state.validation.selectedEntityId);
      const delta = zone.action.kind === "select-next" ? 1 : -1;
      const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + state.entities.length) % state.entities.length;
      const target = state.entities[nextIdx];
      if (target) {
        host.selectEntity(target.id);
      }
      return null;
    }
    case "nudge":
      return host.nudgeSelected(zone.action.dx, zone.action.dy, zone.action.dz);
    case "rotate":
      return host.rotateSelected(zone.action.deltaDeg);
    case "step-param": {
      const { key, direction } = zone.action;
      const selected = state.entities.find((e) => e.id === state.validation.selectedEntityId);
      const spec = selected?.parameters?.find((p) => p.key === key);
      if (!selected || !spec) return null;
      const nextVal = stepEngineeringParameterValue(spec, direction);
      return host.setParameter(selected.id, spec.key, nextVal);
    }
    case "focus-next-fault":
      host.focusNextDiagnostic();
      return null;
    case "capture-pattern":
      host.capturePattern();
      return null;
    case "stamp-pattern": {
      const selected = state.entities.find((e) => e.id === state.validation.selectedEntityId);
      const targetPos: [number, number, number] = selected
        ? [selected.position[0] + 0.35, selected.position[1], selected.position[2] + 0.35]
        : [0, 0, 0];
      return host.stampPattern(targetPos);
    }
    case "undo":
      return host.undo();
    case "redo":
      return host.redo();
  }
}

/**
 * Hit-tests the companion 3D Source Diff & Validation Card (`Accept` / `Revert`).
 */
export function hitTestVrDiffCard(uvX: number, uvY: number): VrDiffCardHitAction | null {
  if (!Number.isFinite(uvX) || !Number.isFinite(uvY)) return null;
  const nx = Math.max(0, Math.min(1, uvX));
  const ny = Math.max(0, Math.min(1, 1 - uvY));
  if (pointInRect(nx, ny, VR_DIFF_CARD_ACCEPT_RECT)) return "accept";
  if (pointInRect(nx, ny, VR_DIFF_CARD_REVERT_RECT)) return "revert";
  return null;
}
