// SPDX-License-Identifier: AGPL-3.0-or-later

import { type PointLike, type PortNormal, type RectLike, type RouterNodeLike, sideToNormal } from "./types.js";

/**
 * Detect whether a diagram node represents a container/compartment that
 * should not act as an obstacle for internal wire routing.
 */
export function isContainerDiagramNode(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const accessor = node as {
    getData?: () => { isContainer?: boolean; compartmentId?: unknown } | undefined;
    data?: { isContainer?: boolean; compartmentId?: unknown } | undefined;
    getChildren?: () => unknown[] | undefined;
    children?: unknown[] | undefined;
  };
  const data = typeof accessor.getData === "function" ? accessor.getData() : accessor.data;
  if (data?.isContainer || data?.compartmentId !== undefined) return true;
  const kids = typeof accessor.getChildren === "function" ? accessor.getChildren() : accessor.children;
  return Array.isArray(kids) && kids.length > 0;
}

/**
 * Extracts the axis-aligned bounding box of an X6 node or node-like object, if available,
 * correctly computing the rotated bounds when the node has a non-zero rotation angle.
 */
export function getNodeBBox(node: RouterNodeLike | null | undefined): RectLike | null {
  if (!node) return null;
  const angle = typeof node.getAngle === "function" ? node.getAngle() || 0 : node.angle || 0;

  if (typeof node.getPosition === "function" && typeof node.getSize === "function") {
    const pos = node.getPosition();
    const size = node.getSize();
    if (
      pos &&
      size &&
      typeof pos.x === "number" &&
      typeof pos.y === "number" &&
      typeof size.width === "number" &&
      typeof size.height === "number" &&
      size.width > 0 &&
      size.height > 0
    ) {
      if (!angle) {
        return { x: pos.x, y: pos.y, width: size.width, height: size.height };
      }
      const rad = (angle * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const rotW = Math.round((size.width * cos + size.height * sin) * 100) / 100;
      const rotH = Math.round((size.width * sin + size.height * cos) * 100) / 100;
      const cx = pos.x + size.width / 2;
      const cy = pos.y + size.height / 2;
      return {
        x: Math.round((cx - rotW / 2) * 100) / 100,
        y: Math.round((cy - rotH / 2) * 100) / 100,
        width: rotW,
        height: rotH,
      };
    }
  }
  if (typeof node.getBBox === "function") {
    const bbox = node.getBBox();
    if (
      bbox &&
      typeof bbox.x === "number" &&
      typeof bbox.y === "number" &&
      typeof bbox.width === "number" &&
      typeof bbox.height === "number" &&
      bbox.width > 0 &&
      bbox.height > 0
    ) {
      return { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
    }
  }
  if (
    typeof node.x === "number" &&
    typeof node.y === "number" &&
    typeof node.width === "number" &&
    typeof node.height === "number" &&
    node.width > 0 &&
    node.height > 0
  ) {
    if (!angle) {
      return { x: node.x, y: node.y, width: node.width, height: node.height };
    }
    const rad = (angle * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const rotW = Math.round((node.width * cos + node.height * sin) * 100) / 100;
    const rotH = Math.round((node.width * sin + node.height * cos) * 100) / 100;
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    return {
      x: Math.round((cx - rotW / 2) * 100) / 100,
      y: Math.round((cy - rotH / 2) * 100) / 100,
      width: rotW,
      height: rotH,
    };
  }
  return null;
}

function parsePortCoord(val: unknown, dimension: number): number | null {
  if (typeof val === "number" && !Number.isNaN(val)) {
    return val;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.endsWith("%")) {
      const pct = parseFloat(trimmed.slice(0, -1));
      if (!Number.isNaN(pct)) {
        return (pct / 100) * dimension;
      }
    }
    const num = parseFloat(trimmed);
    if (!Number.isNaN(num)) {
      return num;
    }
  }
  return null;
}

/**
 * Resolves the world-space coordinates of a port on a node, accounting for node position,
 * rotation, and horizontal/vertical flip state.
 */
export function resolveNodePortWorldPoint(
  node: RouterNodeLike | null | undefined,
  portId?: string,
  fallbackPoint?: PointLike | null,
): PointLike | null {
  if (node && portId) {
    const portProp = typeof node.getPortProp === "function" ? node.getPortProp(portId) : null;
    const portObj = !portProp && typeof node.getPort === "function" ? node.getPort(portId) : null;
    const portList = typeof node.getPorts === "function" ? node.getPorts() : null;
    const matchedPort = portList?.find?.((p) => p && (p.id === portId || p.name === portId));

    let args =
      portProp?.args ??
      portObj?.args ??
      matchedPort?.args ??
      portProp?.position?.args ??
      portObj?.position?.args ??
      matchedPort?.position?.args ??
      (typeof node.getPortProp === "function" ? node.getPortProp(portId, "args") : null);

    const pos = typeof node.getPosition === "function" ? node.getPosition() : null;
    const size = typeof node.getSize === "function" ? node.getSize() : null;
    const nodeX = pos?.x ?? node.x ?? 0;
    const nodeY = pos?.y ?? node.y ?? 0;
    const unrotW = size?.width && size.width > 0 ? size.width : (node.width ?? 0);
    const unrotH = size?.height && size.height > 0 ? size.height : (node.height ?? 0);

    if (!args && unrotW > 0 && unrotH > 0) {
      const groupName =
        portProp?.group ??
        portObj?.group ??
        matchedPort?.group ??
        portProp?.side ??
        portObj?.side ??
        matchedPort?.side ??
        portProp?.position?.name ??
        portObj?.position?.name ??
        matchedPort?.position?.name;
      if (groupName === "left" || groupName === "in") {
        args = { x: 0, y: unrotH / 2 };
      } else if (groupName === "right" || groupName === "out") {
        args = { x: unrotW, y: unrotH / 2 };
      } else if (groupName === "top") {
        args = { x: unrotW / 2, y: 0 };
      } else if (groupName === "bottom") {
        args = { x: unrotW / 2, y: unrotH };
      }
    }

    const parsedX = parsePortCoord(args?.x, unrotW);
    const parsedY = parsePortCoord(args?.y, unrotH);

    if (unrotW > 0 && unrotH > 0 && parsedX !== null && parsedY !== null) {
      const cx = nodeX + unrotW / 2;
      const cy = nodeY + unrotH / 2;
      let dx = parsedX - unrotW / 2;
      let dy = parsedY - unrotH / 2;

      const data =
        typeof node.getData === "function" ? node.getData() : (node as { data?: Record<string, unknown> | null }).data;
      const flipX = Boolean(data?.["flipX"]);
      const flipY = Boolean(data?.["flipY"]);
      if (flipX) dx = -dx;
      if (flipY) dy = -dy;

      const angleDeg = typeof node.getAngle === "function" ? node.getAngle() || 0 : node.angle || 0;
      const rad = (angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rx = dx * cos - dy * sin;
      const ry = dx * sin + dy * cos;

      return {
        x: Math.round((cx + rx) * 100) / 100,
        y: Math.round((cy + ry) * 100) / 100,
      };
    }
  }
  return fallbackPoint ? { x: fallbackPoint.x, y: fallbackPoint.y } : null;
}

/**
 * Infers the cardinal outward normal of a port point relative to its parent node's bounding box.
 */
export function inferPortNormalFromBox(portPt: PointLike, box: RectLike): PortNormal {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const halfW = Math.max(1, box.width / 2);
  const halfH = Math.max(1, box.height / 2);
  const nx = (portPt.x - cx) / halfW;
  const ny = (portPt.y - cy) / halfH;
  if (Math.abs(nx) >= Math.abs(ny)) {
    return nx >= 0 ? sideToNormal("right") : sideToNormal("left");
  }
  return ny >= 0 ? sideToNormal("bottom") : sideToNormal("top");
}

/**
 * Computes the outward cardinal normal vector for a node's port, accounting for node rotation,
 * flip state, and local port coordinates or world-space port position.
 */
export function getPortOutwardNormal(
  node: RouterNodeLike | null | undefined,
  portId?: string,
  portWorldPoint?: PointLike | null,
): PortNormal | null {
  if (!node) return null;
  const bbox = getNodeBBox(node);
  const data =
    typeof node.getData === "function" ? node.getData() : (node as { data?: Record<string, unknown> | null }).data;
  const flipX = Boolean(data?.["flipX"]);
  const flipY = Boolean(data?.["flipY"]);
  const angleDeg = typeof node.getAngle === "function" ? node.getAngle() || 0 : node.angle || 0;

  const rotateNormal = (nx: number, ny: number): PortNormal => {
    let curNx = flipX ? -nx : nx;
    let curNy = flipY ? -ny : ny;
    if (angleDeg) {
      const rad = (angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rx = curNx * cos - curNy * sin;
      const ry = curNx * sin + curNy * cos;
      curNx = rx;
      curNy = ry;
    }
    if (Math.abs(curNx) >= Math.abs(curNy)) {
      return curNx >= 0 ? sideToNormal("right") : sideToNormal("left");
    }
    return curNy >= 0 ? sideToNormal("bottom") : sideToNormal("top");
  };

  if (portId) {
    const portProp = typeof node.getPortProp === "function" ? node.getPortProp(portId) : null;
    const portObj = !portProp && typeof node.getPort === "function" ? node.getPort(portId) : null;
    const portList = typeof node.getPorts === "function" ? node.getPorts() : null;
    const matchedPort = portList?.find?.((p) => p && (p.id === portId || p.name === portId));

    const explicitSide =
      portProp?.side ?? portObj?.side ?? matchedPort?.side ?? portProp?.group ?? portObj?.group ?? matchedPort?.group;

    if (explicitSide === "top" || explicitSide === "bottom" || explicitSide === "left" || explicitSide === "right") {
      const baseNx = explicitSide === "right" ? 1 : explicitSide === "left" ? -1 : 0;
      const baseNy = explicitSide === "bottom" ? 1 : explicitSide === "top" ? -1 : 0;
      return rotateNormal(baseNx, baseNy);
    }
    if (explicitSide === "in") {
      return rotateNormal(-1, 0);
    }
    if (explicitSide === "out") {
      return rotateNormal(1, 0);
    }

    const args =
      portProp?.args ??
      portObj?.args ??
      matchedPort?.args ??
      portProp?.position?.args ??
      portObj?.position?.args ??
      matchedPort?.position?.args ??
      (typeof node.getPortProp === "function" ? node.getPortProp(portId, "args") : null);

    const size = typeof node.getSize === "function" ? node.getSize() : null;
    const unrotW = size?.width && size.width > 0 ? size.width : (bbox?.width ?? 0);
    const unrotH = size?.height && size.height > 0 ? size.height : (bbox?.height ?? 0);
    const parsedX = parsePortCoord(args?.x, unrotW);
    const parsedY = parsePortCoord(args?.y, unrotH);

    if (bbox && parsedX !== null && parsedY !== null && unrotW > 0 && unrotH > 0) {
      const halfW = Math.max(1, unrotW / 2);
      const halfH = Math.max(1, unrotH / 2);
      const localNx = (parsedX - unrotW / 2) / halfW;
      const localNy = (parsedY - unrotH / 2) / halfH;
      return rotateNormal(localNx, localNy);
    }
  }

  if (bbox && portWorldPoint) {
    return inferPortNormalFromBox(portWorldPoint, bbox);
  }
  return null;
}

/**
 * Projects a port anchor outward along its cardinal normal by `stubLength`, ensuring the stub
 * clears the exterior face of `box` when provided.
 */
export function projectPortNormalStub(
  portWorldPoint: PointLike,
  normal: PortNormal,
  stubLength = 10,
  box?: RectLike | null,
): PointLike {
  if (normal.side === "right") {
    const base = box ? Math.max(portWorldPoint.x, box.x + box.width) : portWorldPoint.x;
    return { x: base + stubLength, y: portWorldPoint.y };
  }
  if (normal.side === "left") {
    const base = box ? Math.min(portWorldPoint.x, box.x) : portWorldPoint.x;
    return { x: base - stubLength, y: portWorldPoint.y };
  }
  if (normal.side === "bottom") {
    const base = box ? Math.max(portWorldPoint.y, box.y + box.height) : portWorldPoint.y;
    return { x: portWorldPoint.x, y: base + stubLength };
  }
  const base = box ? Math.min(portWorldPoint.y, box.y) : portWorldPoint.y;
  return { x: portWorldPoint.x, y: base - stubLength };
}

export function shrinkRect(rect: RectLike, inset: number): RectLike {
  const ix = Math.min(inset, Math.max(0, rect.width / 2 - 0.5));
  const iy = Math.min(inset, Math.max(0, rect.height / 2 - 0.5));
  return {
    x: rect.x + ix,
    y: rect.y + iy,
    width: Math.max(1, rect.width - ix * 2),
    height: Math.max(1, rect.height - iy * 2),
  };
}

/**
 * Checks whether an edge polyline violates port outward normals, contains diagonal segments,
 * or impales its source/target component bounding boxes.
 */
export function doesPolylineViolatePortOrBox(
  srcPt: PointLike,
  tgtPt: PointLike,
  vertices: PointLike[],
  srcNormal: PortNormal | null,
  tgtNormal: PortNormal | null,
  srcBox: RectLike | null,
  tgtBox: RectLike | null,
  options?: { allowTangential?: boolean; boxInset?: number },
): boolean {
  const pts: PointLike[] = [srcPt, ...vertices, tgtPt];
  const allowTangential = options?.allowTangential ?? false;
  const boxInset = options?.boxInset ?? 2;

  // 1. Check for diagonal segments or 180-degree reversals
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (Math.abs(a.x - b.x) > 1.5 && Math.abs(a.y - b.y) > 1.5) {
      return true;
    }
  }

  // 2. Check departure direction against srcNormal
  if (srcNormal) {
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i]!.x - srcPt.x;
      const dy = pts[i]!.y - srcPt.y;
      if (Math.abs(dx) + Math.abs(dy) > 0.5) {
        const dot = dx * srcNormal.nx + dy * srcNormal.ny;
        const perp = srcNormal.nx !== 0 ? Math.abs(dy) : Math.abs(dx);
        if (allowTangential) {
          if (dot < -0.5) {
            return true;
          }
        } else if (dot <= 0 || perp > Math.abs(dot) + 0.5) {
          return true;
        }
        break;
      }
    }
  }

  // 3. Check arrival direction against tgtNormal (measured outward from tgtPt)
  if (tgtNormal) {
    for (let i = pts.length - 2; i >= 0; i--) {
      const dx = pts[i]!.x - tgtPt.x;
      const dy = pts[i]!.y - tgtPt.y;
      if (Math.abs(dx) + Math.abs(dy) > 0.5) {
        const dot = dx * tgtNormal.nx + dy * tgtNormal.ny;
        const perp = tgtNormal.nx !== 0 ? Math.abs(dy) : Math.abs(dx);
        if (allowTangential) {
          if (dot < -0.5) {
            return true;
          }
        } else if (dot <= 0 || perp > Math.abs(dot) + 0.5) {
          return true;
        }
        break;
      }
    }
  }

  // 4. Check component body self-impalement
  const shrunkSrc = srcBox ? shrinkRect(srcBox, boxInset) : null;
  const shrunkTgt = tgtBox ? shrinkRect(tgtBox, boxInset) : null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) <= 0.5) continue;
    if (shrunkSrc && segmentIntersectsRect(a, b, shrunkSrc, 0)) {
      return true;
    }
    if (shrunkTgt && segmentIntersectsRect(a, b, shrunkTgt, 0)) {
      return true;
    }
  }

  return false;
}

/**
 * Determines whether an orthogonal line segment intersects an axis-aligned rectangle.
 */
export function segmentIntersectsRect(p1: PointLike, p2: PointLike, rect: RectLike, padding = 4): boolean {
  const minX = rect.x - padding;
  const maxX = rect.x + rect.width + padding;
  const minY = rect.y - padding;
  const maxY = rect.y + rect.height + padding;

  const segMinX = Math.min(p1.x, p2.x);
  const segMaxX = Math.max(p1.x, p2.x);
  const segMinY = Math.min(p1.y, p2.y);
  const segMaxY = Math.max(p1.y, p2.y);

  if (segMaxX < minX || segMinX > maxX || segMaxY < minY || segMinY > maxY) {
    return false;
  }

  // Horizontal segment
  if (Math.abs(p1.y - p2.y) < 0.001) {
    return p1.y >= minY && p1.y <= maxY && segMaxX >= minX && segMinX <= maxX;
  }

  // Vertical segment
  if (Math.abs(p1.x - p2.x) < 0.001) {
    return p1.x >= minX && p1.x <= maxX && segMaxY >= minY && segMinY <= maxY;
  }

  return true;
}

/**
 * Evaluates wire crossings and collinear overlaps between an orthogonal candidate path
 * and an array of existing diagram wires.
 */
export function countPolylineWireCrossings(
  candidate: PointLike[],
  existingWires?: PointLike[][] | null,
): { crossings: number; overlaps: number } {
  if (!existingWires || existingWires.length === 0 || candidate.length < 2) {
    return { crossings: 0, overlaps: 0 };
  }

  let crossings = 0;
  let overlaps = 0;

  for (let i = 0; i < candidate.length - 1; i++) {
    const p1 = candidate[i]!;
    const p2 = candidate[i + 1]!;
    const candH = Math.abs(p1.y - p2.y) <= 0.5;
    const candV = Math.abs(p1.x - p2.x) <= 0.5;
    if (!candH && !candV) continue;

    const cMinX = Math.min(p1.x, p2.x);
    const cMaxX = Math.max(p1.x, p2.x);
    const cMinY = Math.min(p1.y, p2.y);
    const cMaxY = Math.max(p1.y, p2.y);

    for (const wire of existingWires) {
      if (!wire || wire.length < 2) continue;
      for (let j = 0; j < wire.length - 1; j++) {
        const w1 = wire[j]!;
        const w2 = wire[j + 1]!;
        const wireH = Math.abs(w1.y - w2.y) <= 0.5;
        const wireV = Math.abs(w1.x - w2.x) <= 0.5;
        if (!wireH && !wireV) continue;

        const wMinX = Math.min(w1.x, w2.x);
        const wMaxX = Math.max(w1.x, w2.x);
        const wMinY = Math.min(w1.y, w2.y);
        const wMaxY = Math.max(w1.y, w2.y);

        if (candH && wireV) {
          // Candidate is horizontal at y = p1.y, Wire is vertical at x = w1.x
          const x = w1.x;
          const y = p1.y;
          // Must be strictly interior to avoid counting shared port connections as crossings
          if (x > cMinX + 3 && x < cMaxX - 3 && y > wMinY + 3 && y < wMaxY - 3) {
            crossings++;
          }
        } else if (candV && wireH) {
          // Candidate is vertical at x = p1.x, Wire is horizontal at y = w1.y
          const x = p1.x;
          const y = w1.y;
          if (y > cMinY + 3 && y < cMaxY - 3 && x > wMinX + 3 && x < wMaxX - 3) {
            crossings++;
          }
        } else if (candH && wireH) {
          // Both horizontal: check for collinear overlap
          if (Math.abs(p1.y - w1.y) <= 1.0) {
            const overlapMin = Math.max(cMinX, wMinX);
            const overlapMax = Math.min(cMaxX, wMaxX);
            if (overlapMax - overlapMin > 4) {
              overlaps++;
            }
          }
        } else if (candV && wireV) {
          // Both vertical: check for collinear overlap
          if (Math.abs(p1.x - w1.x) <= 1.0) {
            const overlapMin = Math.max(cMinY, wMinY);
            const overlapMax = Math.min(cMaxY, wMaxY);
            if (overlapMax - overlapMin > 4) {
              overlaps++;
            }
          }
        }
      }
    }
  }

  return { crossings, overlaps };
}
