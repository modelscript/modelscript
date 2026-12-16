// SPDX-License-Identifier: AGPL-3.0-or-later
// 2D P&ID Renderer built on std/gfx/gfx2d and std/gfx/scene_ir.

import { stdAlloc } from "../alloc/arena";
import { absF32, clampF32, maxF32, minF32, sqrtF32 } from "../math/elementary";
import {
  gfx2dDrawLine,
  gfx2dDrawText,
  gfx2dFillCircle,
  gfx2dFillRect,
  gfx2dFillTriangle,
  gfx2dStrokeRect,
} from "./gfx2d";
import {
  SceneEntity,
  SceneIr,
  SceneRoute,
  sceneIrGetEntity,
  sceneIrGetRoute,
} from "./scene_ir";
import {
  Crossing,
  D2_FLAG_FLIP_X,
  D2_FLAG_JUMP_3D,
  IconKind,
  Router,
} from "./view";

export struct PidView2d {
  panX: f32;
  panY: f32;
  zoom: f32;
  activeSheetId: i32;
  selectedEntityId: i32;
  hoveredEntityId: i32;
  activeRouteId: i32;
}

export fn pid2dCreateView(activeSheetId: i32): usize {
  let viewPtr: usize = stdAlloc(sizeof(PidView2d) as i32);
  if (viewPtr == 0) return 0;
  let v: PidView2d = changetype<PidView2d>(viewPtr);
  v.panX = 0.0 as f32;
  v.panY = 0.0 as f32;
  v.zoom = 1.0 as f32;
  v.activeSheetId = activeSheetId;
  v.selectedEntityId = 0;
  v.hoveredEntityId = 0;
  v.activeRouteId = 0;
  return viewPtr;
}

function safeZoom(zoom: f32): f32 {
  return zoom > (0.01 as f32) ? zoom : (1.0 as f32);
}

function toScreenX(wx: f32, vpX: f32, panX: f32, zoom: f32): f32 {
  return vpX + panX + wx * zoom;
}

function toScreenY(wy: f32, vpY: f32, panY: f32, zoom: f32): f32 {
  return vpY + panY + wy * zoom;
}

function drawThickSegment(
  g2dPtr: usize,
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  thickness: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  let halfT: f32 = thickness * (0.5 as f32);
  let dx: f32 = x1 - x0;
  let dy: f32 = y1 - y0;
  let eps: f32 = 0.5 as f32;
  if (absF32(dy) <= eps) {
    let minX: f32 = minF32(x0, x1);
    let lenX: f32 = absF32(dx);
    if (lenX > (0.1 as f32)) {
      gfx2dFillRect(g2dPtr, minX - halfT, y0 - halfT, lenX + thickness, thickness, r, g, b, a);
    }
    return;
  }
  if (absF32(dx) <= eps) {
    let minY: f32 = minF32(y0, y1);
    let lenY: f32 = absF32(dy);
    if (lenY > (0.1 as f32)) {
      gfx2dFillRect(g2dPtr, x0 - halfT, minY - halfT, thickness, lenY + thickness, r, g, b, a);
    }
    return;
  }
  gfx2dDrawLine(g2dPtr, x0, y0, x1, y1, r, g, b, a);
  let len: f32 = sqrtF32(dx * dx + dy * dy);
  if (len > (1.0e-4 as f32)) {
    let nx: f32 = (-dy / len) * (0.8 as f32);
    let ny: f32 = (dx / len) * (0.8 as f32);
    gfx2dDrawLine(g2dPtr, x0 + nx, y0 + ny, x1 + nx, y1 + ny, r, g, b, a);
    gfx2dDrawLine(g2dPtr, x0 - nx, y0 - ny, x1 - nx, y1 - ny, r, g, b, a);
  }
}

function drawFlowChevron(
  g2dPtr: usize,
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  flowSpeed: f32,
  zoom: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  let dx: f32 = x1 - x0;
  let dy: f32 = y1 - y0;
  let len: f32 = sqrtF32(dx * dx + dy * dy);
  let minLen: f32 = (14.0 as f32) * zoom;
  if (len < minLen) return;

  let dir: f32 = flowSpeed < (0.0 as f32) ? (-1.0 as f32) : (1.0 as f32);
  let ux: f32 = (dx / len) * dir;
  let uy: f32 = (dy / len) * dir;
  let px: f32 = -uy;
  let py: f32 = ux;

  let mx: f32 = (x0 + x1) * (0.5 as f32);
  let my: f32 = (y0 + y1) * (0.5 as f32);
  let sz: f32 = maxF32(4.0 as f32, (6.0 as f32) * zoom);
  let back: f32 = sz * (0.65 as f32);
  let wing: f32 = sz * (0.75 as f32);

  let tipX: f32 = mx + ux * sz;
  let tipY: f32 = my + uy * sz;
  let w0X: f32 = mx - ux * back + px * wing;
  let w0Y: f32 = my - uy * back + py * wing;
  let w1X: f32 = mx - ux * back - px * wing;
  let w1Y: f32 = my - uy * back - py * wing;

  gfx2dFillTriangle(g2dPtr, tipX, tipY, w0X, w0Y, w1X, w1Y, r, g, b, a);
}

function drawRoutedSegment(
  g2dPtr: usize,
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  routerKind: i32,
  thickness: f32,
  flowSpeed: f32,
  zoom: f32,
  r: f32,
  g: f32,
  b: f32,
  cr: f32,
  cg: f32,
  cb: f32
): void {
  let one: f32 = 1.0 as f32;
  let dx: f32 = absF32(x1 - x0);
  let dy: f32 = absF32(y1 - y0);
  let ortho: bool = routerKind == (Router.Orthogonal as i32) || routerKind == (Router.Manhattan as i32);

  if (ortho && dx > (1.0 as f32) && dy > (1.0 as f32)) {
    let midX: f32 = (x0 + x1) * (0.5 as f32);
    drawThickSegment(g2dPtr, x0, y0, midX, y0, thickness, r, g, b, one);
    drawThickSegment(g2dPtr, midX, y0, midX, y1, thickness, r, g, b, one);
    drawThickSegment(g2dPtr, midX, y1, x1, y1, thickness, r, g, b, one);
    drawFlowChevron(g2dPtr, x0, y0, midX, y0, flowSpeed, zoom, cr, cg, cb, one);
    drawFlowChevron(g2dPtr, midX, y0, midX, y1, flowSpeed, zoom, cr, cg, cb, one);
    drawFlowChevron(g2dPtr, midX, y1, x1, y1, flowSpeed, zoom, cr, cg, cb, one);
  } else {
    drawThickSegment(g2dPtr, x0, y0, x1, y1, thickness, r, g, b, one);
    drawFlowChevron(g2dPtr, x0, y0, x1, y1, flowSpeed, zoom, cr, cg, cb, one);
  }
}

function renderRoute(
  g2dPtr: usize,
  scPtr: usize,
  rt: SceneRoute,
  view: PidView2d,
  vpX: f32,
  vpY: f32,
  zoom: f32
): void {
  let isActive: bool = rt.id == view.activeRouteId && view.activeRouteId > 0;
  let r: f32 = isActive ? (0.98 as f32) : (0.22 as f32);
  let g: f32 = isActive ? (0.75 as f32) : (0.74 as f32);
  let b: f32 = isActive ? (0.18 as f32) : (0.96 as f32);

  let cr: f32 = isActive ? (1.0 as f32) : (0.75 as f32);
  let cg: f32 = isActive ? (0.95 as f32) : (0.96 as f32);
  let cb: f32 = isActive ? (0.45 as f32) : (1.0 as f32);

  let baseDiam: f32 = rt.diameter > (0.0 as f32) ? rt.diameter : (0.2 as f32);
  let thickness: f32 = clampF32(baseDiam * (14.0 as f32) * zoom, 2.0 as f32, 8.0 as f32);
  if (isActive) {
    thickness = thickness + (1.5 as f32);
  }

  if (rt.pts2dPtr != 0 && rt.pts2dCount >= 2) {
    let i: i32 = 0;
    while (i + 1 < rt.pts2dCount) {
      let p0Off: usize = (i * 8) as usize;
      let p1Off: usize = ((i + 1) * 8) as usize;
      let wx0: f32 = load<f32>(rt.pts2dPtr + p0Off);
      let wy0: f32 = load<f32>(rt.pts2dPtr + p0Off + 4);
      let wx1: f32 = load<f32>(rt.pts2dPtr + p1Off);
      let wy1: f32 = load<f32>(rt.pts2dPtr + p1Off + 4);

      let sx0: f32 = toScreenX(wx0, vpX, view.panX, zoom);
      let sy0: f32 = toScreenY(wy0, vpY, view.panY, zoom);
      let sx1: f32 = toScreenX(wx1, vpX, view.panX, zoom);
      let sy1: f32 = toScreenY(wy1, vpY, view.panY, zoom);

      drawRoutedSegment(
        g2dPtr, sx0, sy0, sx1, sy1,
        rt.routerKind, thickness, rt.flowSpeed, zoom,
        r, g, b, cr, cg, cb
      );

      if (rt.crossingKind == (Crossing.SolderDot as i32) && i > 0) {
        gfx2dFillCircle(g2dPtr, sx0, sy0, thickness * (0.9 as f32), 10, cr, cg, cb, 1.0 as f32);
      }
      i += 1;
    }
    return;
  }

  // Auto-route between fromEntityId and toEntityId centers
  let fromPtr: usize = sceneIrGetEntity(scPtr, rt.fromEntityId);
  let toPtr: usize = sceneIrGetEntity(scPtr, rt.toEntityId);
  if (fromPtr == 0 || toPtr == 0) return;

  let fromEnt: SceneEntity = changetype<SceneEntity>(fromPtr);
  let toEnt: SceneEntity = changetype<SceneEntity>(toPtr);
  let fw: f32 = fromEnt.d2W > (0.0 as f32) ? fromEnt.d2W : (64.0 as f32);
  let fh: f32 = fromEnt.d2H > (0.0 as f32) ? fromEnt.d2H : (64.0 as f32);
  let tw: f32 = toEnt.d2W > (0.0 as f32) ? toEnt.d2W : (64.0 as f32);
  let th: f32 = toEnt.d2H > (0.0 as f32) ? toEnt.d2H : (64.0 as f32);

  let sx0: f32 = toScreenX(fromEnt.d2X + fw * (0.5 as f32), vpX, view.panX, zoom);
  let sy0: f32 = toScreenY(fromEnt.d2Y + fh * (0.5 as f32), vpY, view.panY, zoom);
  let sx1: f32 = toScreenX(toEnt.d2X + tw * (0.5 as f32), vpX, view.panX, zoom);
  let sy1: f32 = toScreenY(toEnt.d2Y + th * (0.5 as f32), vpY, view.panY, zoom);

  let effRouter: i32 = rt.routerKind == (Router.Straight as i32) ? (Router.Straight as i32) : (Router.Orthogonal as i32);
  drawRoutedSegment(
    g2dPtr, sx0, sy0, sx1, sy1,
    effRouter, thickness, rt.flowSpeed, zoom,
    r, g, b, cr, cg, cb
  );
}

function drawPumpIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  flipX: bool,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let cx: f32 = sx + sw * (0.5 as f32);
  let cy: f32 = sy + sh * (0.52 as f32);
  let rad: f32 = minF32(sw, sh) * (0.36 as f32);

  // Triangular pedestal base
  gfx2dFillTriangle(
    g2dPtr,
    cx, cy,
    cx - rad * (0.85 as f32), sy + sh - (2.0 as f32),
    cx + rad * (0.85 as f32), sy + sh - (2.0 as f32),
    r * (0.55 as f32), g * (0.55 as f32), b * (0.55 as f32), one
  );

  // Tangential discharge nozzle
  let nozX: f32 = flipX ? (cx - rad * (1.25 as f32)) : cx;
  gfx2dFillRect(
    g2dPtr,
    nozX, cy - rad * (1.05 as f32),
    rad * (1.25 as f32), rad * (0.42 as f32),
    r, g, b, one
  );

  // Outer casing & inner dark ring
  gfx2dFillCircle(g2dPtr, cx, cy, rad, 20, r, g, b, one);
  gfx2dFillCircle(g2dPtr, cx, cy, rad * (0.72 as f32), 18, 0.08 as f32, 0.12 as f32, 0.18 as f32, one);

  // Impeller cross blades
  let vane: f32 = rad * (0.62 as f32);
  gfx2dDrawLine(g2dPtr, cx - vane, cy, cx + vane, cy, r, g, b, one);
  gfx2dDrawLine(g2dPtr, cx, cy - vane, cx, cy + vane, r, g, b, one);
  gfx2dFillCircle(g2dPtr, cx, cy, rad * (0.20 as f32), 10, r, g, b, one);
}

function drawGateValveIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let cx: f32 = sx + sw * (0.5 as f32);
  let cy: f32 = sy + sh * (0.58 as f32);
  let rx: f32 = sw * (0.38 as f32);
  let ry: f32 = sh * (0.28 as f32);

  // Bowtie triangles
  gfx2dFillTriangle(
    g2dPtr,
    cx - rx, cy - ry,
    cx - rx, cy + ry,
    cx, cy,
    r, g, b, one
  );
  gfx2dFillTriangle(
    g2dPtr,
    cx + rx, cy - ry,
    cx + rx, cy + ry,
    cx, cy,
    r, g, b, one
  );

  // Vertical gate stem & T-bar handwheel
  let stemTop: f32 = sy + sh * (0.14 as f32);
  let stemW: f32 = maxF32(2.0 as f32, sw * (0.06 as f32));
  gfx2dFillRect(g2dPtr, cx - stemW * (0.5 as f32), stemTop, stemW, cy - stemTop, r, g, b, one);
  gfx2dFillRect(g2dPtr, cx - rx * (0.65 as f32), stemTop, rx * (1.3 as f32), stemW * (1.2 as f32), r, g, b, one);

  // Center gate bar
  gfx2dFillRect(g2dPtr, cx - stemW * (0.5 as f32), cy - ry * (0.7 as f32), stemW, ry * (1.4 as f32), 0.08 as f32, 0.12 as f32, 0.18 as f32, one);
}

function drawCheckValveIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let cx: f32 = sx + sw * (0.5 as f32);
  let cy: f32 = sy + sh * (0.5 as f32);
  let rx: f32 = sw * (0.36 as f32);
  let ry: f32 = sh * (0.28 as f32);

  // Valve end bars
  let barW: f32 = maxF32(2.0 as f32, sw * (0.06 as f32));
  gfx2dFillRect(g2dPtr, cx - rx, cy - ry, barW, ry * (2.0 as f32), r, g, b, one);
  gfx2dFillRect(g2dPtr, cx + rx - barW, cy - ry, barW, ry * (2.0 as f32), r, g, b, one);

  // Diagonal check flapper & flow arrow
  gfx2dDrawLine(g2dPtr, cx - rx, cy - ry, cx + rx, cy + ry, r, g, b, one);
  gfx2dFillCircle(g2dPtr, cx - rx + barW, cy - ry, barW * (1.3 as f32), 10, r, g, b, one);
  gfx2dFillTriangle(
    g2dPtr,
    cx + rx - barW, cy + ry,
    cx + rx * (0.45 as f32), cy + ry * (0.85 as f32),
    cx + rx * (0.80 as f32), cy + ry * (0.35 as f32),
    r, g, b, one
  );
}

function drawTankIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  isOpen: bool,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let padX: f32 = sw * (0.14 as f32);
  let padY: f32 = sh * (0.10 as f32);
  let tx: f32 = sx + padX;
  let ty: f32 = sy + padY;
  let tw: f32 = sw - padX * (2.0 as f32);
  let th: f32 = sh - padY * (2.0 as f32);
  let wall: f32 = maxF32(2.0 as f32, sw * (0.055 as f32));

  // Vessel interior + liquid fill in lower 55%
  gfx2dFillRect(g2dPtr, tx, ty, tw, th, 0.08 as f32, 0.13 as f32, 0.20 as f32, one);
  let liqH: f32 = th * (0.55 as f32);
  gfx2dFillRect(g2dPtr, tx + wall, ty + th - liqH, tw - wall * (2.0 as f32), liqH - wall, 0.12 as f32, 0.45 as f32, 0.72 as f32, 0.85 as f32);

  // Left, right, bottom walls
  gfx2dFillRect(g2dPtr, tx, ty, wall, th, r, g, b, one);
  gfx2dFillRect(g2dPtr, tx + tw - wall, ty, wall, th, r, g, b, one);
  gfx2dFillRect(g2dPtr, tx, ty + th - wall, tw, wall, r, g, b, one);

  if (isOpen) {
    // Open top lip flanges
    gfx2dFillRect(g2dPtr, tx - wall, ty, wall * (2.5 as f32), wall, r, g, b, one);
    gfx2dFillRect(g2dPtr, tx + tw - wall * (1.5 as f32), ty, wall * (2.5 as f32), wall, r, g, b, one);
  } else {
    // Closed roof cap
    gfx2dFillRect(g2dPtr, tx, ty, tw, wall, r, g, b, one);
    gfx2dFillCircle(g2dPtr, tx + tw * (0.5 as f32), ty + wall * (0.5 as f32), tw * (0.18 as f32), 12, r, g, b, one);
  }
}

function drawInstrumentIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  isFlowMeter: bool,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let cx: f32 = sx + sw * (0.5 as f32);
  let cy: f32 = sy + sh * (0.44 as f32);
  let rad: f32 = minF32(sw, sh) * (0.34 as f32);
  let stemW: f32 = maxF32(2.0 as f32, sw * (0.05 as f32));

  // Impulse stem down
  gfx2dFillRect(g2dPtr, cx - stemW * (0.5 as f32), cy + rad * (0.8 as f32), stemW, sy + sh - (cy + rad * (0.8 as f32)), r, g, b, one);

  // Outer bubble & inner dial
  gfx2dFillCircle(g2dPtr, cx, cy, rad, 18, r, g, b, one);
  gfx2dFillCircle(g2dPtr, cx, cy, rad * (0.76 as f32), 16, 0.08 as f32, 0.12 as f32, 0.18 as f32, one);

  if (isFlowMeter) {
    gfx2dFillTriangle(
      g2dPtr,
      cx - rad * (0.45 as f32), cy - rad * (0.35 as f32),
      cx - rad * (0.45 as f32), cy + rad * (0.35 as f32),
      cx, cy,
      r, g, b, one
    );
    gfx2dFillTriangle(
      g2dPtr,
      cx + rad * (0.45 as f32), cy - rad * (0.35 as f32),
      cx + rad * (0.45 as f32), cy + rad * (0.35 as f32),
      cx, cy,
      r, g, b, one
    );
  } else {
    // Pressure gauge horizontal line + dial needle
    gfx2dDrawLine(g2dPtr, cx - rad * (0.7 as f32), cy, cx + rad * (0.7 as f32), cy, r, g, b, one);
    gfx2dDrawLine(g2dPtr, cx, cy, cx + rad * (0.52 as f32), cy - rad * (0.52 as f32), 0.98 as f32, 0.65 as f32, 0.20 as f32, one);
    gfx2dFillCircle(g2dPtr, cx, cy, rad * (0.14 as f32), 8, r, g, b, one);
  }
}

function drawBlowerIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let cx: f32 = sx + sw * (0.5 as f32);
  let cy: f32 = sy + sh * (0.5 as f32);
  let rad: f32 = minF32(sw, sh) * (0.38 as f32);

  gfx2dFillCircle(g2dPtr, cx, cy, rad, 18, r, g, b, one);
  gfx2dFillCircle(g2dPtr, cx, cy, rad * (0.74 as f32), 16, 0.08 as f32, 0.12 as f32, 0.18 as f32, one);
  gfx2dFillTriangle(g2dPtr, cx, cy, cx - rad * (0.45 as f32), cy - rad * (0.55 as f32), cx + rad * (0.45 as f32), cy - rad * (0.55 as f32), r, g, b, one);
  gfx2dFillTriangle(g2dPtr, cx, cy, cx - rad * (0.45 as f32), cy + rad * (0.55 as f32), cx + rad * (0.45 as f32), cy + rad * (0.55 as f32), r, g, b, one);
}

function drawGenericIcon(
  g2dPtr: usize,
  sx: f32,
  sy: f32,
  sw: f32,
  sh: f32,
  r: f32,
  g: f32,
  b: f32
): void {
  let one: f32 = 1.0 as f32;
  let pad: f32 = minF32(sw, sh) * (0.14 as f32);
  let bx: f32 = sx + pad;
  let by: f32 = sy + pad;
  let bw: f32 = sw - pad * (2.0 as f32);
  let bh: f32 = sh - pad * (2.0 as f32);
  gfx2dFillRect(g2dPtr, bx, by, bw, bh, 0.10 as f32, 0.15 as f32, 0.22 as f32, one);
  gfx2dStrokeRect(g2dPtr, bx, by, bw, bh, r, g, b, one);
  gfx2dDrawLine(g2dPtr, bx, by, bx + bw, by + bh, r, g, b, one);
}

function renderEntity(
  g2dPtr: usize,
  ent: SceneEntity,
  view: PidView2d,
  vpX: f32,
  vpY: f32,
  vpW: f32,
  vpH: f32,
  zoom: f32
): void {
  let w: f32 = ent.d2W > (0.0 as f32) ? ent.d2W : (64.0 as f32);
  let h: f32 = ent.d2H > (0.0 as f32) ? ent.d2H : (64.0 as f32);
  let sx: f32 = toScreenX(ent.d2X, vpX, view.panX, zoom);
  let sy: f32 = toScreenY(ent.d2Y, vpY, view.panY, zoom);
  let sw: f32 = w * zoom;
  let sh: f32 = h * zoom;

  // Viewport culling when vpW/vpH are positive
  if (vpW > (0.0 as f32) && vpH > (0.0 as f32)) {
    if (sx + sw < vpX || sx > vpX + vpW || sy + sh < vpY || sy > vpY + vpH) {
      return;
    }
  }

  let isSelected: bool = ent.id == view.selectedEntityId && view.selectedEntityId > 0;
  let isHovered: bool = ent.id == view.hoveredEntityId && view.hoveredEntityId > 0;
  let isJump3d: bool = (ent.d2Flags & D2_FLAG_JUMP_3D) != 0;
  let one: f32 = 1.0 as f32;

  // Highlight colors: orange for selectedEntityId, green for D2_FLAG_JUMP_3D
  let icR: f32 = 0.85 as f32;
  let icG: f32 = 0.90 as f32;
  let icB: f32 = 0.96 as f32;

  if (isJump3d) {
    icR = 0.13 as f32;
    icG = 0.82 as f32;
    icB = 0.45 as f32;
  }
  if (isSelected) {
    icR = 0.98 as f32;
    icG = 0.55 as f32;
    icB = 0.12 as f32;
  }

  // Green 3D-jump badge frame & corner indicator
  if (isJump3d) {
    let pad3d: f32 = 3.0 as f32;
    gfx2dStrokeRect(g2dPtr, sx - pad3d, sy - pad3d, sw + pad3d * (2.0 as f32), sh + pad3d * (2.0 as f32), 0.13 as f32, 0.82 as f32, 0.45 as f32, one);
    gfx2dFillRect(g2dPtr, sx + sw - (8.0 as f32), sy - pad3d, 9.0 as f32, 6.0 as f32, 0.13 as f32, 0.82 as f32, 0.45 as f32, one);
  }

  // Hover frame
  if (isHovered && !isSelected) {
    let hPad: f32 = 4.0 as f32;
    gfx2dStrokeRect(g2dPtr, sx - hPad, sy - hPad, sw + hPad * (2.0 as f32), sh + hPad * (2.0 as f32), 0.96 as f32, 0.85 as f32, 0.30 as f32, one);
  }

  // Orange selection double-frame
  if (isSelected) {
    let sPad1: f32 = 5.0 as f32;
    let sPad2: f32 = 7.0 as f32;
    gfx2dStrokeRect(g2dPtr, sx - sPad1, sy - sPad1, sw + sPad1 * (2.0 as f32), sh + sPad1 * (2.0 as f32), 0.98 as f32, 0.55 as f32, 0.12 as f32, one);
    gfx2dStrokeRect(g2dPtr, sx - sPad2, sy - sPad2, sw + sPad2 * (2.0 as f32), sh + sPad2 * (2.0 as f32), 0.98 as f32, 0.55 as f32, 0.12 as f32, one);
  }

  // Dispatch distinct ISA/P&ID vector symbol
  let kind: i32 = ent.iconKind;
  let flipX: bool = (ent.d2Flags & D2_FLAG_FLIP_X) != 0;
  if (kind == (IconKind.CentrifugalPump as i32)) {
    drawPumpIcon(g2dPtr, sx, sy, sw, sh, flipX, icR, icG, icB);
  } else if (kind == (IconKind.GateValve as i32)) {
    drawGateValveIcon(g2dPtr, sx, sy, sw, sh, icR, icG, icB);
  } else if (kind == (IconKind.CheckValve as i32)) {
    drawCheckValveIcon(g2dPtr, sx, sy, sw, sh, icR, icG, icB);
  } else if (kind == (IconKind.TankOpen as i32)) {
    drawTankIcon(g2dPtr, sx, sy, sw, sh, true, icR, icG, icB);
  } else if (kind == (IconKind.TankClosed as i32)) {
    drawTankIcon(g2dPtr, sx, sy, sw, sh, false, icR, icG, icB);
  } else if (kind == (IconKind.PressureGauge as i32)) {
    drawInstrumentIcon(g2dPtr, sx, sy, sw, sh, false, icR, icG, icB);
  } else if (kind == (IconKind.FlowMeter as i32)) {
    drawInstrumentIcon(g2dPtr, sx, sy, sw, sh, true, icR, icG, icB);
  } else if (kind == (IconKind.Blower as i32)) {
    drawBlowerIcon(g2dPtr, sx, sy, sw, sh, icR, icG, icB);
  } else {
    drawGenericIcon(g2dPtr, sx, sy, sw, sh, icR, icG, icB);
  }

  // Tag label centered below entity
  if (ent.tagPtr != 0 && ent.tagLen > 0) {
    let textScale: f32 = maxF32(1.0 as f32, zoom * (1.2 as f32));
    let charW: f32 = (6.0 as f32) * textScale;
    let labelW: f32 = (ent.tagLen as f32) * charW;
    let labelX: f32 = sx + sw * (0.5 as f32) - labelW * (0.5 as f32);
    let labelY: f32 = sy + sh + (6.0 as f32) * zoom;
    gfx2dDrawText(g2dPtr, ent.tagPtr, ent.tagLen, labelX, labelY, textScale, icR, icG, icB, one);
  }
}

export fn pid2dRenderSheet(
  g2dPtr: usize,
  scPtr: usize,
  viewPtr: usize,
  vpX: f32,
  vpY: f32,
  vpW: f32,
  vpH: f32
): void {
  if (g2dPtr == 0 || scPtr == 0 || viewPtr == 0) return;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let view: PidView2d = changetype<PidView2d>(viewPtr);
  let zoom: f32 = safeZoom(view.zoom);

  if (vpW > (2.0 as f32) && vpH > (2.0 as f32)) {
    gfx2dStrokeRect(g2dPtr, vpX, vpY, vpW, vpH, 0.25 as f32, 0.34 as f32, 0.46 as f32, 1.0 as f32);
  }

  // 1. Render routed pipes on activeSheetId first (underneath equipment icons)
  for (let ri: i32 = 1; ri <= sc.routeCount; ri += 1) {
    let rtPtr: usize = sceneIrGetRoute(scPtr, ri);
    if (rtPtr == 0) continue;
    let rt: SceneRoute = changetype<SceneRoute>(rtPtr);
    if (rt.sheetId != view.activeSheetId) continue;
    renderRoute(g2dPtr, scPtr, rt, view, vpX, vpY, zoom);
  }

  // 2. Render entities on activeSheetId
  for (let ei: i32 = 1; ei <= sc.entityCount; ei += 1) {
    let entPtr: usize = sceneIrGetEntity(scPtr, ei);
    if (entPtr == 0) continue;
    let ent: SceneEntity = changetype<SceneEntity>(entPtr);
    if (ent.sheetId != view.activeSheetId) continue;
    renderEntity(g2dPtr, ent, view, vpX, vpY, vpW, vpH, zoom);
  }
}

export fn pid2dHitTest(scPtr: usize, viewPtr: usize, mouseX: f32, mouseY: f32): i32 {
  if (scPtr == 0 || viewPtr == 0) return 0;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let view: PidView2d = changetype<PidView2d>(viewPtr);
  let zoom: f32 = safeZoom(view.zoom);

  let wx: f32 = (mouseX - view.panX) / zoom;
  let wy: f32 = (mouseY - view.panY) / zoom;

  // Iterate reverse draw order so top-most overlapping entity wins
  let ei: i32 = sc.entityCount;
  while (ei >= 1) {
    let entPtr: usize = sceneIrGetEntity(scPtr, ei);
    if (entPtr != 0) {
      let ent: SceneEntity = changetype<SceneEntity>(entPtr);
      if (ent.sheetId == view.activeSheetId) {
        let w: f32 = ent.d2W > (0.0 as f32) ? ent.d2W : (64.0 as f32);
        let h: f32 = ent.d2H > (0.0 as f32) ? ent.d2H : (64.0 as f32);
        if (wx >= ent.d2X && wx <= ent.d2X + w && wy >= ent.d2Y && wy <= ent.d2Y + h) {
          return ent.id;
        }
      }
    }
    ei -= 1;
  }
  return 0;
}
