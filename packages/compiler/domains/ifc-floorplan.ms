// SPDX-License-Identifier: AGPL-3.0-or-later
// Native ModelScript IFC 2D Architectural Floorplan Cut-Plane Slicer.
import { alloc } from "../stage0/arena";

export struct IfcWall3D {
  entityId: i32;
  cx: f64;
  cy: f64;
  zMin: f64;
  zMax: f64;
  length: f64;
  thickness: f64;
}

export struct FloorplanSegment2D {
  entityId: i32;
  hit: i32;
  x1: f64;
  y1: f64;
  x2: f64;
  y2: f64;
}

@unsafe
export function sliceWallAtHeight(wallPtr: usize, cutZ: f64): usize {
  let w: IfcWall3D = changetype<IfcWall3D>(wallPtr);
  let segPtr: usize = alloc(sizeof(FloorplanSegment2D) as i32);
  let seg: FloorplanSegment2D = changetype<FloorplanSegment2D>(segPtr);
  seg.entityId = w.entityId;
  if (cutZ < w.zMin || cutZ > w.zMax) {
    seg.hit = 0;
    seg.x1 = 0.0;
    seg.y1 = 0.0;
    seg.x2 = 0.0;
    seg.y2 = 0.0;
    return segPtr;
  }
  seg.hit = 1;
  seg.x1 = w.cx - (w.length * 0.5);
  seg.y1 = w.cy;
  seg.x2 = w.cx + (w.length * 0.5);
  seg.y2 = w.cy;
  return segPtr;
}
