// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstDocumentSession, CstXmlAdapter, type CstTextEdit } from "@modelscript/dsl/unparser";
import { getMasterComponentSchema } from "../catalog/master-library-schemas.js";
import { buildPscadComponentDropEdits, type PscadForeignDropInfo } from "../drop-edits.js";
import type { Pt } from "../model/pscad-model.js";
import { computePortWorldPosition, parsePscx } from "../parser/pscx-parser.js";
import type { PscxModule } from "../types.js";
import { createPscadCstSession, planPscadEditsOnSession, splicesToTextEdits, type PscadEditOp } from "./edit-engine.js";

/**
 * Translates diagram-protocol actions (move, connect, updateParameter, ...) into structural
 * PSCAD edits. Anything that cannot be resolved against the XML model is reported in
 * `unresolved` so callers can fall back to another strategy instead of guessing.
 */
export interface DiagramEdge {
  id?: string;
  source: string;
  target: string;
  points?: Pt[];
}

export type DiagramAction =
  | {
      type: "move";
      items: {
        name: string;
        x: number;
        y: number;
        width: number;
        height: number;
        rotation?: number;
        edges?: DiagramEdge[];
      }[];
    }
  | {
      type: "resize";
      item?: {
        name: string;
        x: number;
        y: number;
        width: number;
        height: number;
        rotation?: number;
        edges?: DiagramEdge[];
      };
      items?: {
        name: string;
        x: number;
        y: number;
        width: number;
        height: number;
        rotation?: number;
        edges?: DiagramEdge[];
      }[];
    }
  | { type: "rotate"; item: { name: string; rotation?: number } }
  | { type: "toggleDisable"; name: string; disabled?: boolean }
  | { type: "updateParameter"; name: string; parameter: string; value: unknown }
  | { type: "updateProperty"; name: string; key: string; value: unknown }
  | { type: "updateName"; oldName: string; newName: string }
  | {
      type: "addComponent";
      className: string;
      name?: string;
      x: number;
      y: number;
      rotation?: number;
      parameters?: Record<string, unknown>;
      section?: string;
      foreignInfo?: PscadForeignDropInfo;
    }
  | {
      type: "pasteSubgraph";
      nodes: {
        className: string;
        x: number;
        y: number;
        rotation?: number;
        parameters?: Record<string, unknown>;
      }[];
      edges: {
        sourceIdx: number;
        sourcePort?: string;
        targetIdx: number;
        targetPort?: string;
      }[];
      section?: string;
    }
  | { type: "deleteComponents"; names: string[] }
  | {
      type: "connect";
      source: string;
      target: string;
      sourcePort?: string;
      targetPort?: string;
      points?: Pt[];
      section?: string;
    }
  | { type: "disconnect"; id?: string; edgeId?: string; source: string; target: string }
  | { type: "moveEdge"; edges: DiagramEdge[] }
  | {
      type: "reconnect";
      edgeId?: string;
      oldSource: string;
      oldTarget: string;
      newSource: string;
      newTarget: string;
      newSourcePort?: string;
      newTargetPort?: string;
      points?: Pt[];
    }
  | { type: "copySelection"; ids: string[]; targetDefinition?: string; dx?: number; dy?: number }
  | { type: "syncSubmodulePorts"; definition: string; componentId?: string }
  | { type: string };

export interface PlannedDiagramEdits {
  edits: ReturnType<typeof splicesToTextEdits>;
  createdIds: string[];
  unresolved: string[];
  renderHint: "none" | "immediate" | "debounced";
}

const stripPrefix = (raw: string): string =>
  raw.startsWith("cmp_") || raw.startsWith("bus_")
    ? raw.slice(4)
    : raw.startsWith("wire_")
      ? raw.slice(5)
      : raw.startsWith("sticky_")
        ? raw.slice(7)
        : raw;

export interface ObstacleBox {
  id?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

function segmentIntersectsBox(p1: Pt, p2: Pt, box: ObstacleBox): boolean {
  const minX = box.x - box.w / 2;
  const maxX = box.x + box.w / 2;
  const minY = box.y - box.h / 2;
  const maxY = box.y + box.h / 2;
  const sx1 = Math.min(p1.x, p2.x);
  const sx2 = Math.max(p1.x, p2.x);
  const sy1 = Math.min(p1.y, p2.y);
  const sy2 = Math.max(p1.y, p2.y);
  // Strict interior intersection so endpoints on component boundary ports don't trigger false positives
  return sx2 > minX + 2 && sx1 < maxX - 2 && sy2 > minY + 2 && sy1 < maxY - 2;
}

/**
 * Makes every segment axis-aligned by inserting elbows (horizontal-first by default, or
 * vertical-first / Z-bend when an obstacle box blocks the horizontal-first elbow), and
 * collapses consecutive duplicate or collinear points.
 */
export function orthogonalize(points: Pt[], obstacles?: ObstacleBox[]): Pt[] {
  const raw: Pt[] = [];
  for (const p of points) {
    const prev = raw[raw.length - 1];
    if (prev && prev.x !== p.x && prev.y !== p.y) {
      const horizElbow: Pt = { x: p.x, y: prev.y };
      const vertElbow: Pt = { x: prev.x, y: p.y };
      if (obstacles && obstacles.length > 0) {
        const horizBlocked = obstacles.some(
          (b) => segmentIntersectsBox(prev, horizElbow, b) || segmentIntersectsBox(horizElbow, p, b),
        );
        const vertBlocked = obstacles.some(
          (b) => segmentIntersectsBox(prev, vertElbow, b) || segmentIntersectsBox(vertElbow, p, b),
        );
        if (horizBlocked && !vertBlocked) {
          raw.push(vertElbow);
        } else if (horizBlocked && vertBlocked) {
          // Bounded A* orthogonal grid search (18px PSCAD grid) around obstacle boxes
          const STEP = 18;
          const snap = (v: number) => Math.round(v / STEP) * STEP;
          const sx = snap(prev.x);
          const sy = snap(prev.y);
          const gx = snap(p.x);
          const gy = snap(p.y);
          const key = (x: number, y: number) => `${x},${y}`;
          const isBlocked = (a: Pt, b: Pt) => obstacles.some((ob) => segmentIntersectsBox(a, b, ob));
          const open: { x: number; y: number; g: number; f: number }[] = [
            { x: sx, y: sy, g: 0, f: Math.abs(gx - sx) + Math.abs(gy - sy) },
          ];
          const cameFrom = new Map<string, Pt>();
          const gScore = new Map<string, number>([[key(sx, sy), 0]]);
          const closed = new Set<string>();
          let found: Pt[] | null = null;
          let iters = 0;
          while (open.length > 0 && iters++ < 400) {
            open.sort((a, b) => a.f - b.f);
            const cur = open.shift()!;
            const ck = key(cur.x, cur.y);
            if (Math.abs(cur.x - gx) <= STEP && Math.abs(cur.y - gy) <= STEP) {
              const path: Pt[] = [];
              let trace: Pt | undefined = { x: cur.x, y: cur.y };
              while (trace) {
                path.unshift(trace);
                trace = cameFrom.get(key(trace.x, trace.y));
              }
              found = path;
              break;
            }
            closed.add(ck);
            const dirs: [number, number][] = [
              [STEP, 0],
              [-STEP, 0],
              [0, STEP],
              [0, -STEP],
            ];
            for (const [dx, dy] of dirs) {
              const nx = cur.x + dx;
              const ny = cur.y + dy;
              const nk = key(nx, ny);
              if (closed.has(nk)) continue;
              if (isBlocked(cur, { x: nx, y: ny })) continue;
              const tentG = cur.g + STEP;
              if (tentG < (gScore.get(nk) ?? Infinity)) {
                cameFrom.set(nk, { x: cur.x, y: cur.y });
                gScore.set(nk, tentG);
                open.push({ x: nx, y: ny, g: tentG, f: tentG + Math.abs(gx - nx) + Math.abs(gy - ny) });
              }
            }
          }
          if (found && found.length > 1) {
            for (const fp of found.slice(1)) raw.push(fp);
            const lastF = found[found.length - 1]!;
            if (lastF.x !== p.x && lastF.y !== p.y) raw.push({ x: p.x, y: lastF.y });
          } else {
            const midX = Math.round((prev.x + p.x) / 2 / 18) * 18;
            raw.push({ x: midX, y: prev.y }, { x: midX, y: p.y });
          }
        } else {
          raw.push(horizElbow);
        }
      } else {
        raw.push(horizElbow);
      }
    }
    raw.push({ x: p.x, y: p.y });
  }
  // Collapse duplicate and collinear intermediate points
  const out: Pt[] = [];
  for (const pt of raw) {
    const last = out[out.length - 1];
    if (last && last.x === pt.x && last.y === pt.y) continue;
    if (out.length >= 2) {
      const prev2 = out[out.length - 2]!;
      const prev1 = out[out.length - 1]!;
      if ((prev2.x === prev1.x && prev1.x === pt.x) || (prev2.y === prev1.y && prev1.y === pt.y)) {
        out[out.length - 1] = pt;
        continue;
      }
    }
    out.push(pt);
  }
  return out;
}

export function planDiagramActions(text: string, actions: DiagramAction[]): PlannedDiagramEdits {
  const session = createPscadCstSession(text);
  try {
    return planDiagramActionsOnSession(session, actions);
  } finally {
    session.dispose();
  }
}

/**
 * CST-backed diagram action planner operating directly on a live incremental {@link CstDocumentSession}.
 *
 * Reuses the session's live CST tree (zero redundant full re-parses) and remains resilient when
 * unrelated regions of the XML document contain syntax errors: healthy `<User>`, `<Wire>`, `<Bus>`,
 * `<Sticky>`, and `<schematic>` CST nodes are still indexed and surgically edited via {@link CstTransaction}.
 */
export function planDiagramActionsOnSession(
  session: CstDocumentSession,
  actions: ReadonlyArray<DiagramAction>,
): PlannedDiagramEdits {
  const text = session.text;

  let project: ReturnType<typeof parsePscx> | null = null;
  try {
    project = parsePscx(text, session.tree ? { cstTree: session.tree } : undefined);
  } catch {
    project = null;
  }

  const modules: PscxModule[] = project ? [project.rootModule, ...project.subModules.values()] : [];
  const legacyCmps = modules.flatMap((m) => m.components);
  const legacyBuses = modules.flatMap((m) => m.buses);
  const legacyWires = modules.flatMap((m) => m.wires);
  const legacyStickies = modules.flatMap((m) => m.stickies ?? []);

  // Build healthy CST-backed component/wire index directly from the parsed project and session CST
  // with zero redundant XML re-parsing.
  interface LightInstance {
    id: string;
    defnName: string;
    x: number;
    y: number;
    w: number;
    h: number;
    params: Map<string, string>;
  }
  interface LightWire {
    id: string;
    tagName: string;
    vertices: Pt[];
  }

  const instanceList: Array<{ i: LightInstance }> = legacyCmps.map((c) => {
    const params = new Map<string, string>();
    for (const [k, v] of Object.entries(c.parameters)) {
      params.set(k, String(v));
    }
    return {
      i: {
        id: c.id,
        defnName: c.definitionName,
        x: c.position.x,
        y: c.position.y,
        w: c.width ?? 54,
        h: c.height ?? 36,
        params,
      },
    };
  });
  const knownInstIds = new Set(instanceList.map(({ i }) => i.id));

  const wireList: Array<{ w: LightWire }> = [];
  const knownWireIds = new Set<string>();

  // Harvest wire/bus CST nodes first so tagName ("Wire" vs "Bus") is exact, and also recover any healthy nodes
  // missed due to syntax errors elsewhere in the file.
  if (session.rootNode) {
    const cstUsers = CstXmlAdapter.findElements(session.rootNode, text, (_n, tag) => {
      const l = tag.toLowerCase();
      return l === "user" || l === "component";
    });
    for (const uNode of cstUsers) {
      const id = CstXmlAdapter.getAttribute(uNode, "id", text)?.value;
      if (!id || knownInstIds.has(id)) continue;
      knownInstIds.add(id);
      const params = new Map<string, string>();
      const pl = CstXmlAdapter.getChildElements(uNode).find(
        (c) => (CstXmlAdapter.getTagName(c, text) ?? "").toLowerCase() === "paramlist",
      );
      if (pl) {
        for (const p of CstXmlAdapter.getChildElements(pl)) {
          if ((CstXmlAdapter.getTagName(p, text) ?? "").toLowerCase() !== "param") continue;
          const pn = CstXmlAdapter.getAttribute(p, "name", text)?.value;
          const pv = CstXmlAdapter.getAttribute(p, "value", text)?.value;
          if (pn !== undefined && pv !== undefined) params.set(pn, pv);
        }
      }
      instanceList.push({
        i: {
          id,
          defnName:
            CstXmlAdapter.getAttribute(uNode, "defn", text)?.value ??
            CstXmlAdapter.getAttribute(uNode, "name", text)?.value ??
            "",
          x: Number(CstXmlAdapter.getAttribute(uNode, "x", text)?.value ?? "0"),
          y: Number(CstXmlAdapter.getAttribute(uNode, "y", text)?.value ?? "0"),
          w: Number(CstXmlAdapter.getAttribute(uNode, "w", text)?.value ?? "54"),
          h: Number(CstXmlAdapter.getAttribute(uNode, "h", text)?.value ?? "36"),
          params,
        },
      });
    }

    const cstWires = CstXmlAdapter.findElements(session.rootNode, text, (_n, tag) => {
      const l = tag.toLowerCase();
      return l === "wire" || l === "bus";
    });
    for (const wNode of cstWires) {
      const id = CstXmlAdapter.getAttribute(wNode, "id", text)?.value;
      if (!id || knownWireIds.has(id)) continue;
      knownWireIds.add(id);
      const bx = Number(CstXmlAdapter.getAttribute(wNode, "x", text)?.value ?? "0");
      const by = Number(CstXmlAdapter.getAttribute(wNode, "y", text)?.value ?? "0");
      const verts = CstXmlAdapter.getChildElements(wNode)
        .filter((c) => (CstXmlAdapter.getTagName(c, text) ?? "").toLowerCase() === "vertex")
        .map((v) => ({
          x: bx + Number(CstXmlAdapter.getAttribute(v, "x", text)?.value ?? "0"),
          y: by + Number(CstXmlAdapter.getAttribute(v, "y", text)?.value ?? "0"),
        }));
      wireList.push({
        w: {
          id,
          tagName: CstXmlAdapter.getTagName(wNode, text) ?? "Wire",
          vertices: verts,
        },
      });
    }
  }
  for (const lw of legacyWires) {
    if (!knownWireIds.has(lw.id)) {
      knownWireIds.add(lw.id);
      wireList.push({ w: { id: lw.id, tagName: "Wire", vertices: lw.vertices } });
    }
  }
  for (const lb of legacyBuses) {
    if (!knownWireIds.has(lb.id)) {
      knownWireIds.add(lb.id);
      wireList.push({
        w: {
          id: lb.id,
          tagName: "Bus",
          vertices: lb.vertices ?? [{ x: lb.position.x, y: lb.position.y }],
        },
      });
    }
  }

  const instances = instanceList;
  const wires = wireList;
  const obstacles: ObstacleBox[] = instances.map(({ i }) => ({
    id: i.id,
    x: i.x,
    y: i.y,
    w: i.w > 0 ? i.w : 54,
    h: i.h > 0 ? i.h : 36,
  }));

  const ops: PscadEditOp[] = [];
  const unresolved: string[] = [];
  let renderHint: "none" | "immediate" | "debounced" = "none";
  const touchedWires = new Set<string>();

  const findInst = (name: string) => {
    const id = stripPrefix(name);
    return (
      instances.find(({ i }) => i.id === id || i.id === name) ??
      instances.find(({ i }) => (i.params.get("Name") ?? i.params.get("name")) === name)
    );
  };
  const findBus = (name: string) => {
    const id = stripPrefix(name);
    return legacyBuses.find((b) => b.id === id || b.id === name || b.name === name);
  };
  const wireIndex = (name: string) => {
    const id = stripPrefix(name);
    return wires.find(({ w }) => w.id === id || w.id === name);
  };
  interface VirtualNodeEntry {
    name?: string | undefined;
    className: string;
    x: number;
    y: number;
    rotation: number;
    mirror: boolean;
    ports: { name: string; position: Pt }[];
  }
  const virtualNodes: VirtualNodeEntry[] = [];
  const resolvePortsForClass = (className: string): { name: string; position: Pt }[] => {
    const schema = getMasterComponentSchema(className);
    if (schema?.ports?.length) {
      return schema.ports.map((p) => ({ name: p.name, position: { x: p.offsetX, y: p.offsetY } }));
    }
    const cleanCls = className.includes(":") ? className.split(":").pop()! : className;
    const matchCmp = legacyCmps.find(
      (c) =>
        c.definitionName === className ||
        (c.definitionName.includes(":") ? c.definitionName.split(":").pop()! : c.definitionName) === cleanCls,
    );
    if (matchCmp?.ports?.length) {
      return matchCmp.ports.map((p) => ({ name: p.name, position: p.position }));
    }
    if (className === "master:bus" || className === "Bus") {
      return [
        { name: "in", position: { x: 0, y: 0 } },
        { name: "mid", position: { x: 0, y: 36 } },
        { name: "out", position: { x: 0, y: 72 } },
      ];
    }
    return [];
  };
  const resolveVirtualPortWorld = (entry: VirtualNodeEntry, portName?: string): Pt => {
    const cleanPort = portName ? portName.replace(/^cmp_[^_]+_/, "").replace(/^bus_[^_]+_/, "") : undefined;
    const p =
      (cleanPort
        ? entry.ports.find(
            (q) =>
              q.name === cleanPort ||
              q.name === portName ||
              cleanPort.endsWith(`_${q.name}`) ||
              q.name.toLowerCase() === cleanPort.toLowerCase(),
          )
        : undefined) ?? entry.ports[0];
    if (!p) return { x: Math.round(entry.x), y: Math.round(entry.y) };
    const w = computePortWorldPosition({ x: entry.x, y: entry.y }, p.position, entry.rotation, entry.mirror);
    return { x: Math.round(w.x), y: Math.round(w.y) };
  };
  const portWorld = (endpoint: string, port?: string): Pt | undefined => {
    const [cell, dotted] = endpoint.includes(".") ? endpoint.split(".", 2) : [endpoint, undefined];
    const id = stripPrefix(cell ?? endpoint);
    const cmp = legacyCmps.find((c) => c.id === id || c.id === endpoint || c.instanceName === endpoint);
    if (!cmp) {
      const bus = findBus(cell ?? endpoint);
      if (bus) {
        const want = (port ?? dotted ?? "").toLowerCase();
        const len = bus.length ?? 80;
        if (want === `${bus.id.toLowerCase()}_out` || want === "out") {
          return { x: Math.round(bus.position.x + len), y: Math.round(bus.position.y) };
        }
        if (want === `${bus.id.toLowerCase()}_mid` || want === "mid") {
          return { x: Math.round(bus.position.x + len / 2), y: Math.round(bus.position.y) };
        }
        return { x: Math.round(bus.position.x), y: Math.round(bus.position.y) };
      }
      const vEntry = virtualNodes.find((v) => v.name && (v.name === cell || v.name === endpoint || v.name === id));
      if (vEntry) {
        return resolveVirtualPortWorld(vEntry, port ?? dotted);
      }
      return undefined;
    }
    const want = port ?? dotted;
    const p =
      (want ? cmp.ports.find((q) => q.name === want || q.id === want || q.id === `${cmp.id}_${want}`) : undefined) ??
      cmp.ports[0];
    if (!p) return { x: cmp.position.x, y: cmp.position.y };
    const w = computePortWorldPosition(cmp.position, p.position, cmp.rotation ?? 0, Boolean(cmp.mirror));
    return { x: Math.round(w.x), y: Math.round(w.y) };
  };
  const tokensOf = (ep: string): string[] => {
    const raw = ep.trim();
    const t = new Set([raw, stripPrefix(raw)]);
    if (raw.includes(".")) {
      const [c, p] = raw.split(".", 2);
      if (c) {
        t.add(c);
        t.add(stripPrefix(c));
      }
      if (p) t.add(p);
    }
    return [...t];
  };
  const portMatchesEndpoint = (portId: string | undefined, ep: string): boolean => {
    if (!portId) return false;
    const raw = ep.trim();
    if (raw.includes(".")) {
      const [c, p] = raw.split(".", 2);
      const cleanC = c ? stripPrefix(c) : "";
      if (p && (portId === p || (cleanC && portId === `${cleanC}_${p}`))) return true;
      // Buses store bus.id as startPortId/endPortId while diagram endpoints use busId.busId_in|out|mid
      if (c && (portId === c || portId === cleanC)) return true;
      return false;
    }
    const clean = stripPrefix(raw);
    return portId === raw || portId === clean || portId.startsWith(`${clean}_`);
  };
  const wireMatchesDirectEndpoints = (wid: string, source: string, target: string): boolean => {
    const lw = legacyWires.find((w) => w.id === wid);
    if (!lw) return false;
    return (
      (portMatchesEndpoint(lw.startPortId, source) && portMatchesEndpoint(lw.endPortId, target)) ||
      (portMatchesEndpoint(lw.startPortId, target) && portMatchesEndpoint(lw.endPortId, source))
    );
  };
  const wireTouches = (wid: string, ep: string): boolean => {
    const lw = legacyWires.find((w) => w.id === wid);
    if (!lw) return false;
    const toks = tokensOf(ep);
    return lw.connectedPortIds.some((pid) => toks.some((t) => pid === t || pid.startsWith(`${t}_`)));
  };
  const matchWire = (e: { id?: string | undefined; source: string; target: string }) => {
    if (e.id) {
      const direct = wireIndex(e.id);
      if (direct) return direct;
    }
    const direct = wireIndex(e.source);
    if (direct) return direct;
    const exact = wires.find(({ w }) => wireMatchesDirectEndpoints(w.id, e.source, e.target));
    if (exact) return exact;
    return wires.find(({ w }) => wireTouches(w.id, e.source) && wireTouches(w.id, e.target));
  };
  const setPoints = (wid: string, pts: Pt[], customObstacles?: ObstacleBox[]) => {
    if (touchedWires.has(wid)) return;
    touchedWires.add(wid);
    ops.push({ type: "setWirePoints", id: wid, points: orthogonalize(pts, customObstacles ?? obstacles) });
  };
  const orientCode = (rotation: number, flipX?: boolean, flipY?: boolean, currentMirror?: boolean): number => {
    const curMir = Boolean(currentMirror);
    const deg0 = ((Math.round(rotation) % 360) + 360) % 360;
    if (deg0 % 90 !== 0) {
      return deg0;
    }
    let rotIdx = (deg0 / 90) % 4;
    if (flipX === undefined && flipY === undefined) {
      return curMir ? rotIdx + 4 : rotIdx;
    }
    const nextMir = Boolean(flipX) !== Boolean(flipY);
    const didHorizFlip = !flipY && nextMir !== curMir;
    const didVertFlip = Boolean(flipY);
    if (didHorizFlip) {
      // Screen-space horizontal flip: 0<->4, 2<->6, 1<->7, 3<->5
      if (rotIdx === 1) rotIdx = 3;
      else if (rotIdx === 3) rotIdx = 1;
    } else if (didVertFlip) {
      // Screen-space vertical flip: 0<->6, 2<->4, 1<->5, 3<->7
      if (rotIdx === 0) rotIdx = 2;
      else if (rotIdx === 2) rotIdx = 0;
    }
    return nextMir ? rotIdx + 4 : rotIdx;
  };
  const stretchAttachedWires = (
    dx: number,
    dy: number,
    isAttached: (portId: string | undefined) => boolean,
    excludeObstacleId?: string,
  ) => {
    for (const lw of legacyWires) {
      if (touchedWires.has(lw.id)) continue;
      const startAttached = isAttached(lw.startPortId);
      const endAttached = isAttached(lw.endPortId);
      if (!startAttached && !endAttached) continue;
      let pts = lw.vertices.map((v) => ({ x: v.x, y: v.y }));
      if (pts.length < 2) continue;

      if (startAttached && endAttached) {
        pts = pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
      } else if (startAttached) {
        const oldStart = { ...pts[0]! };
        pts[0] = { x: oldStart.x + dx, y: oldStart.y + dy };
        if (pts.length === 2) {
          const wasHoriz = oldStart.y === pts[1]!.y;
          const wasVert = oldStart.x === pts[1]!.x;
          if (wasHoriz && pts[0]!.y !== pts[1]!.y && pts[0]!.x !== pts[1]!.x) {
            const midX = Math.round((pts[0]!.x + pts[1]!.x) / 2 / 18) * 18;
            if (midX === pts[0]!.x) {
              pts = [pts[0]!, { x: pts[0]!.x, y: pts[1]!.y }, pts[1]!];
            } else if (midX === pts[1]!.x) {
              pts = [pts[0]!, { x: pts[1]!.x, y: pts[0]!.y }, pts[1]!];
            } else {
              pts = [pts[0]!, { x: midX, y: pts[0]!.y }, { x: midX, y: pts[1]!.y }, pts[1]!];
            }
          } else if (wasVert && pts[0]!.x !== pts[1]!.x && pts[0]!.y !== pts[1]!.y) {
            const midY = Math.round((pts[0]!.y + pts[1]!.y) / 2 / 18) * 18;
            if (midY === pts[0]!.y) {
              pts = [pts[0]!, { x: pts[1]!.x, y: pts[0]!.y }, pts[1]!];
            } else if (midY === pts[1]!.y) {
              pts = [pts[0]!, { x: pts[0]!.x, y: pts[1]!.y }, pts[1]!];
            } else {
              pts = [pts[0]!, { x: pts[0]!.x, y: midY }, { x: pts[1]!.x, y: midY }, pts[1]!];
            }
          }
        } else {
          if (pts[1]!.x === oldStart.x) pts[1]!.x = pts[0]!.x;
          else if (pts[1]!.y === oldStart.y) pts[1]!.y = pts[0]!.y;
        }
      } else if (endAttached) {
        const lastIdx = pts.length - 1;
        const oldEnd = { ...pts[lastIdx]! };
        pts[lastIdx] = { x: oldEnd.x + dx, y: oldEnd.y + dy };
        if (pts.length === 2) {
          const wasHoriz = pts[0]!.y === oldEnd.y;
          const wasVert = pts[0]!.x === oldEnd.x;
          if (wasHoriz && pts[0]!.y !== pts[1]!.y && pts[0]!.x !== pts[1]!.x) {
            const midX = Math.round((pts[0]!.x + pts[1]!.x) / 2 / 18) * 18;
            if (midX === pts[0]!.x) {
              pts = [pts[0]!, { x: pts[0]!.x, y: pts[1]!.y }, pts[1]!];
            } else if (midX === pts[1]!.x) {
              pts = [pts[0]!, { x: pts[1]!.x, y: pts[0]!.y }, pts[1]!];
            } else {
              pts = [pts[0]!, { x: midX, y: pts[0]!.y }, { x: midX, y: pts[1]!.y }, pts[1]!];
            }
          } else if (wasVert && pts[0]!.x !== pts[1]!.x && pts[0]!.y !== pts[1]!.y) {
            const midY = Math.round((pts[0]!.y + pts[1]!.y) / 2 / 18) * 18;
            if (midY === pts[0]!.y) {
              pts = [pts[0]!, { x: pts[1]!.x, y: pts[0]!.y }, pts[1]!];
            } else if (midY === pts[1]!.y) {
              pts = [pts[0]!, { x: pts[0]!.x, y: pts[1]!.y }, pts[1]!];
            } else {
              pts = [pts[0]!, { x: pts[0]!.x, y: midY }, { x: pts[1]!.x, y: midY }, pts[1]!];
            }
          }
        } else {
          const prevIdx = lastIdx - 1;
          if (pts[prevIdx]!.x === oldEnd.x) pts[prevIdx]!.x = pts[lastIdx]!.x;
          else if (pts[prevIdx]!.y === oldEnd.y) pts[prevIdx]!.y = pts[lastIdx]!.y;
        }
      }
      if (wireIndex(lw.id)) {
        const relevantObstacles = excludeObstacleId ? obstacles.filter((b) => b.id !== excludeObstacleId) : obstacles;
        setPoints(lw.id, pts, relevantObstacles);
      }
    }
  };

  for (const action of actions) {
    switch (action.type) {
      case "move": {
        const a = action as Extract<DiagramAction, { type: "move" }>;
        for (const item of a.items as Array<
          Extract<DiagramAction, { type: "move" }>["items"][number] & {
            id?: string;
            flipX?: boolean;
            flipY?: boolean;
            connectedOnly?: boolean;
          }
        >) {
          // `connectedOnly` items are unmoved neighbors sent for Modelica Placement materialization.
          if (item.connectedOnly) continue;
          const targetKey = item.id || item.name;
          const busHit = findBus(stripPrefix(targetKey)) ?? findBus(stripPrefix(item.name));
          if (targetKey.startsWith("bus_") || item.name.startsWith("bus_") || busHit) {
            const busId = busHit?.id ?? stripPrefix(targetKey.startsWith("bus_") ? targetKey : item.name);
            const nx = Math.round(item.x);
            const ny = Math.round(item.height > 0 ? item.y + item.height / 2 : item.y);
            ops.push({
              type: "resizeBus",
              id: busId,
              x: nx,
              y: ny,
            });
            renderHint = "immediate";
            if (item.edges?.length) {
              for (const edge of item.edges) {
                const w = edge.points && edge.points.length >= 2 ? matchWire(edge) : undefined;
                if (w && edge.points) setPoints(w.w.id, edge.points);
              }
            }
            if (busHit) {
              const dx = nx - busHit.position.x;
              const dy = ny - busHit.position.y;
              if (dx !== 0 || dy !== 0) {
                stretchAttachedWires(dx, dy, (pid) => pid === busId);
              }
            }
            continue;
          }
          const stickyHit = modules
            .flatMap((m) => m.stickies ?? [])
            .find((s) => s.id === stripPrefix(targetKey) || s.id === stripPrefix(item.name));
          if (targetKey.startsWith("sticky_") || item.name.startsWith("sticky_") || stickyHit) {
            const stickyId = stickyHit?.id ?? stripPrefix(targetKey.startsWith("sticky_") ? targetKey : item.name);
            ops.push({
              type: "editSticky",
              id: stickyId,
              x: Math.round(item.x),
              y: Math.round(item.y),
              ...(item.width > 0 ? { w: Math.round(item.width) } : {}),
              ...(item.height > 0 ? { h: Math.round(item.height) } : {}),
            });
            renderHint = "immediate";
            continue;
          }
          const hit = (item.id ? findInst(item.id) : undefined) ?? findInst(item.name);
          if (!hit) {
            unresolved.push(item.name);
            continue;
          }
          const nx = Math.round(item.width > 0 ? item.x + item.width / 2 : item.x);
          const ny = Math.round(item.height > 0 ? item.y + item.height / 2 : item.y);
          const move: PscadEditOp = { type: "moveComponent", id: hit.i.id, x: nx, y: ny };
          const lc = legacyCmps.find((c) => c.id === hit.i.id);
          const oldOrient = lc?.mirror
            ? (Math.round((lc.rotation ?? 0) / 90) % 4) + 4
            : Math.round((lc?.rotation ?? 0) / 90) % 4;
          let nextOrient = oldOrient;
          if (item.rotation !== undefined || item.flipX !== undefined || item.flipY !== undefined) {
            const curRot = item.rotation ?? lc?.rotation ?? 0;
            nextOrient = orientCode(curRot, item.flipX, item.flipY, lc?.mirror);
            (move as { orient?: number }).orient = nextOrient;
          }
          ops.push(move);
          renderHint = "immediate";
          if (item.edges?.length) {
            for (const edge of item.edges) {
              const w = edge.points && edge.points.length >= 2 ? matchWire(edge) : undefined;
              if (w && edge.points) setPoints(w.w.id, edge.points);
            }
          }
          const dx = nx - hit.i.x;
          const dy = ny - hit.i.y;
          const orientChanged = nextOrient !== oldOrient;
          if (dx !== 0 || dy !== 0 || orientChanged) {
            const obs = obstacles.find((b) => b.id === hit.i.id);
            if (obs) {
              obs.x = nx;
              obs.y = ny;
            }
            if (orientChanged && lc) {
              const newDeg = nextOrient >= 0 && nextOrient <= 7 ? (nextOrient % 4) * 90 : nextOrient;
              const newMirror = nextOrient >= 4 && nextOrient <= 7;
              const oldPortPos = new Map<string, Pt>();
              const newPortPos = new Map<string, Pt>();
              for (const p of lc.ports) {
                const opw = computePortWorldPosition(lc.position, p.position, lc.rotation ?? 0, Boolean(lc.mirror));
                const npw = computePortWorldPosition({ x: nx, y: ny }, p.position, newDeg, newMirror);
                oldPortPos.set(p.id, { x: Math.round(opw.x), y: Math.round(opw.y) });
                newPortPos.set(p.id, { x: Math.round(npw.x), y: Math.round(npw.y) });
              }
              for (const lw of legacyWires) {
                if (touchedWires.has(lw.id) || lw.vertices.length < 2) continue;
                const startOld = lw.startPortId ? oldPortPos.get(lw.startPortId) : undefined;
                const startNew = lw.startPortId ? newPortPos.get(lw.startPortId) : undefined;
                const endOld = lw.endPortId ? oldPortPos.get(lw.endPortId) : undefined;
                const endNew = lw.endPortId ? newPortPos.get(lw.endPortId) : undefined;
                if (!startNew && !endNew) continue;
                const pts = lw.vertices.map((v) => ({ x: v.x, y: v.y }));
                if (startNew && startOld && (startNew.x !== startOld.x || startNew.y !== startOld.y)) {
                  pts[0] = startNew;
                }
                if (endNew && endOld && (endNew.x !== endOld.x || endNew.y !== endOld.y)) {
                  pts[pts.length - 1] = endNew;
                }
                if (wireIndex(lw.id)) {
                  setPoints(
                    lw.id,
                    pts,
                    obstacles.filter((b) => b.id !== hit.i.id),
                  );
                }
              }
            } else {
              const ids = new Set(lc?.ports.map((p) => p.id) ?? []);
              stretchAttachedWires(dx, dy, (pid) => Boolean(pid && ids.has(pid)), hit.i.id);
            }
          }
        }
        break;
      }
      case "resize": {
        const a = action as Extract<DiagramAction, { type: "resize" }>;
        const resizeItems = a.items ?? (a.item ? [a.item] : []);
        for (const item of resizeItems) {
          const cleanId = stripPrefix(item.name);
          const busHit = findBus(cleanId) ?? findBus(item.name);
          const isBus =
            Boolean(busHit) ||
            item.name.startsWith("bus_") ||
            wires.some(({ w }) => (w.id === cleanId || w.id === item.name) && w.tagName.toLowerCase() === "bus");
          if (isBus) {
            ops.push({
              type: "resizeBus",
              id: busHit?.id ?? cleanId,
              x: Math.round(item.x),
              y: Math.round(item.height > 0 ? item.y + item.height / 2 : item.y),
              ...(item.width > 0 ? { w: Math.round(item.width) } : {}),
              ...(item.height > 0 ? { h: Math.round(item.height) } : {}),
            });
            renderHint = "immediate";
            continue;
          }
          const isSticky =
            item.name.startsWith("sticky_") ||
            legacyStickies.some((s) => s.id === cleanId || s.id === item.name) ||
            CstXmlAdapter.findElementByAttr(session.rootNode, text, "id", cleanId, "Sticky") !== null;
          if (isSticky) {
            ops.push({
              type: "editSticky",
              id: cleanId,
              x: Math.round(item.x),
              y: Math.round(item.y),
              ...(item.width > 0 ? { w: Math.round(item.width) } : {}),
              ...(item.height > 0 ? { h: Math.round(item.height) } : {}),
            });
            renderHint = "immediate";
            continue;
          }
          const hit = findInst(item.name);
          if (!hit) {
            unresolved.push(item.name);
            continue;
          }
          const nx = Math.round(item.width > 0 ? item.x + item.width / 2 : item.x);
          const ny = Math.round(item.height > 0 ? item.y + item.height / 2 : item.y);
          ops.push({ type: "moveComponent", id: hit.i.id, x: nx, y: ny });
          renderHint = "immediate";
        }
        break;
      }
      case "rotate": {
        const a = action as Extract<DiagramAction, { type: "rotate" }>;
        const hit = findInst(a.item.name);
        if (!hit) {
          unresolved.push(a.item.name);
          break;
        }
        const lc = legacyCmps.find((c) => c.id === hit.i.id);
        const nextOrient = orientCode(a.item.rotation ?? 0, undefined, undefined, Boolean(lc?.mirror));
        ops.push({
          type: "moveComponent",
          id: hit.i.id,
          x: hit.i.x,
          y: hit.i.y,
          orient: nextOrient,
        });
        if (lc) {
          const newDeg = nextOrient >= 0 && nextOrient <= 7 ? (nextOrient % 4) * 90 : nextOrient;
          const oldPortPos = new Map<string, Pt>();
          const newPortPos = new Map<string, Pt>();
          for (const p of lc.ports) {
            const opw = computePortWorldPosition(lc.position, p.position, lc.rotation ?? 0, Boolean(lc.mirror));
            const npw = computePortWorldPosition(lc.position, p.position, newDeg, Boolean(lc.mirror));
            oldPortPos.set(p.id, { x: Math.round(opw.x), y: Math.round(opw.y) });
            newPortPos.set(p.id, { x: Math.round(npw.x), y: Math.round(npw.y) });
          }
          for (const lw of legacyWires) {
            if (touchedWires.has(lw.id) || lw.vertices.length < 2) continue;
            const startOld = lw.startPortId ? oldPortPos.get(lw.startPortId) : undefined;
            const startNew = lw.startPortId ? newPortPos.get(lw.startPortId) : undefined;
            const endOld = lw.endPortId ? oldPortPos.get(lw.endPortId) : undefined;
            const endNew = lw.endPortId ? newPortPos.get(lw.endPortId) : undefined;
            if (!startNew && !endNew) continue;
            const pts = lw.vertices.map((v) => ({ x: v.x, y: v.y }));
            if (startNew && startOld && (startNew.x !== startOld.x || startNew.y !== startOld.y)) {
              pts[0] = startNew;
            }
            if (endNew && endOld && (endNew.x !== endOld.x || endNew.y !== endOld.y)) {
              pts[pts.length - 1] = endNew;
            }
            setPoints(lw.id, pts);
          }
        }
        renderHint = "immediate";
        break;
      }
      case "toggleDisable": {
        const a = action as Extract<DiagramAction, { type: "toggleDisable" }>;
        const hit = findInst(a.name);
        if (!hit) {
          unresolved.push(a.name);
          break;
        }
        ops.push({ type: "toggleDisable", id: hit.i.id, disabled: a.disabled });
        renderHint = "immediate";
        break;
      }
      case "updateParameter":
      case "updateProperty": {
        const a = action as { name: string; parameter?: string; key?: string; value: unknown };
        const key = a.parameter ?? a.key;
        const hit = findInst(a.name);
        if (hit && key) {
          ops.push({ type: "setParameter", id: hit.i.id, name: key, value: String(a.value) });
          renderHint = "debounced";
          break;
        }
        const bus = key ? findBus(a.name) : undefined;
        if (bus && key) {
          const lower = key.toLowerCase();
          if (lower === "name") {
            ops.push({ type: "resizeBus", id: bus.id, name: String(a.value) });
            renderHint = "debounced";
            break;
          }
          if (lower === "basekv" || lower === "vbase" || lower === "v_base" || lower === "vm") {
            ops.push({ type: "resizeBus", id: bus.id, baseKV: String(a.value) });
            renderHint = "debounced";
            break;
          }
        }
        const stickyId = stripPrefix(a.name);
        const stickyHit =
          legacyStickies.find((s) => s.id === stickyId || s.id === a.name) ??
          (a.name.startsWith("sticky_") ||
          CstXmlAdapter.findElementByAttr(session.rootNode, text, "id", stickyId, "Sticky") !== null
            ? { id: stickyId }
            : undefined);
        if (stickyHit && key) {
          const lower = key.toLowerCase();
          if (lower === "text" || lower === "rawtext" || lower === "label") {
            ops.push({ type: "editSticky", id: stickyHit.id, text: String(a.value) });
            renderHint = "immediate";
            break;
          }
          const numVal = Number(a.value);
          if (Number.isFinite(numVal)) {
            if (
              lower === "x" ||
              lower === "y" ||
              lower === "w" ||
              lower === "width" ||
              lower === "h" ||
              lower === "height"
            ) {
              const field = lower === "width" ? "w" : lower === "height" ? "h" : lower;
              ops.push({ type: "editSticky", id: stickyHit.id, [field]: numVal });
              renderHint = "immediate";
              break;
            }
          }
        }
        unresolved.push(a.name);
        break;
      }
      case "updateName": {
        const a = action as Extract<DiagramAction, { type: "updateName" }>;
        const hit = findInst(a.oldName);
        if (hit) {
          const isNetEndpoint = /datalabel|xnode|pgb|pin|port/i.test(hit.i.defnName);
          const oldNetName = hit.i.params.get("Name") ?? hit.i.params.get("name");
          if (isNetEndpoint && oldNetName) {
            ops.push({
              type: "renameNet",
              oldName: oldNetName,
              newName: a.newName,
            });
          } else {
            ops.push({
              type: "setParameter",
              id: hit.i.id,
              name: hit.i.params.has("name") ? "name" : "Name",
              value: a.newName,
            });
          }
          renderHint = "immediate";
          break;
        }
        const bus = findBus(a.oldName);
        if (bus) {
          ops.push({ type: "resizeBus", id: bus.id, name: a.newName });
          renderHint = "immediate";
          break;
        }
        unresolved.push(a.oldName);
        break;
      }
      case "addComponent": {
        const a = action as Extract<DiagramAction, { type: "addComponent" }>;
        if (a.className === "master:bus" || a.className === "Bus") {
          const busName =
            a.name ?? (a.parameters && typeof a.parameters["Name"] === "string" ? a.parameters["Name"] : undefined);
          const baseKV =
            a.parameters && (a.parameters["BaseKV"] !== undefined || a.parameters["vbase"] !== undefined)
              ? String(a.parameters["BaseKV"] ?? a.parameters["vbase"])
              : undefined;
          ops.push({
            type: "addBus",
            ...(a.section ? { definition: a.section } : {}),
            ...(busName ? { name: busName } : {}),
            ...(baseKV !== undefined ? { baseKV } : {}),
            x: Math.round(a.x),
            y: Math.round(a.y),
            w: 0,
            h: 72,
          });
          virtualNodes.push({
            name: busName,
            className: "master:bus",
            x: Math.round(a.x),
            y: Math.round(a.y),
            rotation: 0,
            mirror: false,
            ports: resolvePortsForClass("master:bus"),
          });
          renderHint = "immediate";
          break;
        }
        const schema = getMasterComponentSchema(a.className);
        const params: Record<string, string> = {};
        for (const p of schema?.parameters ?? []) params[p.key] = String(p.defaultValue);
        if (a.parameters) {
          for (const [k, v] of Object.entries(a.parameters)) {
            if (v !== undefined && v !== null) params[k] = String(v);
          }
        }
        if (a.name) params["Name"] = a.name;
        const rot = a.rotation;
        const orient = rot !== undefined ? orientCode(rot) : undefined;
        ops.push({
          type: "addComponent",
          ...(a.section ? { definition: a.section } : {}),
          defn: a.className,
          x: a.x,
          y: a.y,
          ...(schema ? { w: schema.defaultWidth, h: schema.defaultHeight } : {}),
          ...(orient !== undefined ? { orient } : {}),
          params,
        });
        virtualNodes.push({
          name: a.name ?? params["Name"],
          className: a.className,
          x: a.x,
          y: a.y,
          rotation: rot ?? 0,
          mirror: Boolean(orient !== undefined && orient >= 4 && orient <= 7),
          ports: resolvePortsForClass(a.className),
        });
        renderHint = "immediate";
        break;
      }
      case "pasteSubgraph": {
        const a = action as Extract<DiagramAction, { type: "pasteSubgraph" }>;
        const pastedNodes: VirtualNodeEntry[] = [];
        for (const node of a.nodes ?? []) {
          const isBus = node.className === "master:bus" || node.className === "Bus";
          if (isBus) {
            const busName =
              node.parameters && typeof node.parameters["Name"] === "string" ? node.parameters["Name"] : undefined;
            const baseKV =
              node.parameters && (node.parameters["BaseKV"] !== undefined || node.parameters["vbase"] !== undefined)
                ? String(node.parameters["BaseKV"] ?? node.parameters["vbase"])
                : undefined;
            ops.push({
              type: "addBus",
              ...(a.section ? { definition: a.section } : {}),
              ...(busName ? { name: busName } : {}),
              ...(baseKV !== undefined ? { baseKV } : {}),
              x: Math.round(node.x),
              y: Math.round(node.y),
              w: 0,
              h: 72,
            });
            const vEntry: VirtualNodeEntry = {
              name: busName,
              className: "master:bus",
              x: Math.round(node.x),
              y: Math.round(node.y),
              rotation: 0,
              mirror: false,
              ports: resolvePortsForClass("master:bus"),
            };
            pastedNodes.push(vEntry);
            virtualNodes.push(vEntry);
          } else {
            const stripped = node.className.replace(/^__LIB__:/, "").replace(/^PSCAD\./i, "");
            const schema = getMasterComponentSchema(stripped) ?? getMasterComponentSchema(node.className);
            const resolvedClass = schema?.className ?? stripped;
            const params: Record<string, string> = {};
            for (const p of schema?.parameters ?? []) params[p.key] = String(p.defaultValue);
            if (node.parameters) {
              for (const [k, v] of Object.entries(node.parameters)) {
                if (v !== undefined && v !== null) params[k] = String(v);
              }
            }
            const orient = node.rotation !== undefined ? orientCode(node.rotation) : undefined;
            ops.push({
              type: "addComponent",
              ...(a.section ? { definition: a.section } : {}),
              defn: resolvedClass,
              x: node.x,
              y: node.y,
              ...(schema ? { w: schema.defaultWidth, h: schema.defaultHeight } : {}),
              ...(orient !== undefined ? { orient } : {}),
              params,
            });
            const vEntry: VirtualNodeEntry = {
              name: params["Name"],
              className: resolvedClass,
              x: node.x,
              y: node.y,
              rotation: node.rotation ?? 0,
              mirror: Boolean(orient !== undefined && orient >= 4 && orient <= 7),
              ports: resolvePortsForClass(resolvedClass),
            };
            pastedNodes.push(vEntry);
            virtualNodes.push(vEntry);
          }
        }
        for (const edge of a.edges ?? []) {
          const srcNode = pastedNodes[edge.sourceIdx];
          const tgtNode = pastedNodes[edge.targetIdx];
          if (!srcNode || !tgtNode) {
            unresolved.push(`pasteSubgraph:${edge.sourceIdx}->${edge.targetIdx}`);
            continue;
          }
          const s = resolveVirtualPortWorld(srcNode, edge.sourcePort);
          const d = resolveVirtualPortWorld(tgtNode, edge.targetPort);
          ops.push({
            type: "addWire",
            ...(a.section ? { definition: a.section } : {}),
            points: orthogonalize([s, d], obstacles),
          });
        }
        renderHint = "immediate";
        break;
      }
      case "deleteComponents": {
        const a = action as Extract<DiagramAction, { type: "deleteComponents" }>;
        for (const n of a.names) {
          const hit = findInst(n);
          if (hit) {
            ops.push({ type: "removeComponent", id: hit.i.id });
            const lc = legacyCmps.find((c) => c.id === hit.i.id);
            const portIds = new Set(lc?.ports.map((p) => p.id) ?? []);
            for (const lw of legacyWires) {
              if (touchedWires.has(lw.id)) continue;
              const attached =
                (lw.startPortId !== undefined && portIds.has(lw.startPortId)) ||
                (lw.endPortId !== undefined && portIds.has(lw.endPortId));
              if (attached && wireIndex(lw.id)) {
                touchedWires.add(lw.id);
                ops.push({ type: "removeWire", id: lw.id });
              }
            }
            renderHint = "immediate";
            continue;
          }
          const bus = findBus(n);
          if (bus) {
            ops.push({ type: "removeWire", id: bus.id });
            for (const lw of legacyWires) {
              if (touchedWires.has(lw.id)) continue;
              if ((lw.startPortId === bus.id || lw.endPortId === bus.id) && wireIndex(lw.id)) {
                touchedWires.add(lw.id);
                ops.push({ type: "removeWire", id: lw.id });
              }
            }
            renderHint = "immediate";
            continue;
          }
          const wire = wireIndex(n);
          if (wire) {
            if (!touchedWires.has(wire.w.id)) {
              touchedWires.add(wire.w.id);
              ops.push({ type: "removeWire", id: wire.w.id });
            }
            renderHint = "immediate";
            continue;
          }
          const stickyId = stripPrefix(n);
          const sticky =
            legacyStickies.find((s) => s.id === stickyId || s.id === n) ??
            (n.startsWith("sticky_") ||
            CstXmlAdapter.findElementByAttr(session.rootNode, text, "id", stickyId, "Sticky") !== null
              ? { id: stickyId }
              : undefined);
          if (sticky) {
            ops.push({ type: "removeSticky", id: sticky.id });
            renderHint = "immediate";
            continue;
          }
          unresolved.push(n);
        }
        break;
      }
      case "connect": {
        const a = action as Extract<DiagramAction, { type: "connect" }>;
        let pts = a.points && a.points.length >= 2 ? a.points : undefined;
        if (!pts) {
          const s = portWorld(a.source, a.sourcePort);
          const d = portWorld(a.target, a.targetPort);
          if (!s || !d) {
            unresolved.push(`${a.source}->${a.target}`);
            break;
          }
          pts = [s, d];
        }
        ops.push({
          type: "addWire",
          ...(a.section ? { definition: a.section } : {}),
          points: orthogonalize(pts, obstacles),
        });
        renderHint = "immediate";
        break;
      }
      case "disconnect": {
        const a = action as Extract<DiagramAction, { type: "disconnect" }>;
        const w = matchWire({ id: a.id ?? a.edgeId, source: a.source, target: a.target });
        if (!w) {
          unresolved.push(`${a.source}->${a.target}`);
          break;
        }
        if (!touchedWires.has(w.w.id)) {
          touchedWires.add(w.w.id);
          ops.push({ type: "removeWire", id: w.w.id });
        }
        renderHint = "immediate";
        break;
      }
      case "moveEdge": {
        const a = action as Extract<DiagramAction, { type: "moveEdge" }>;
        for (const e of a.edges) {
          if (!e.points || e.points.length < 2) continue;
          const w = matchWire(e);
          if (!w) {
            unresolved.push(`${e.source}->${e.target}`);
            continue;
          }
          setPoints(w.w.id, e.points);
          renderHint = "immediate";
        }
        break;
      }
      case "reconnect": {
        const a = action as Extract<DiagramAction, { type: "reconnect" }>;
        const w = matchWire({ id: a.edgeId, source: a.oldSource, target: a.oldTarget });
        if (!w) {
          unresolved.push(`${a.oldSource}->${a.oldTarget}`);
          break;
        }
        let pts = a.points && a.points.length >= 2 ? a.points : undefined;
        if (!pts) {
          const s = portWorld(a.newSource, a.newSourcePort) ?? w.w.vertices[0];
          const d = portWorld(a.newTarget, a.newTargetPort) ?? w.w.vertices[w.w.vertices.length - 1];
          if (!s || !d) {
            unresolved.push(`${a.newSource}->${a.newTarget}`);
            break;
          }
          pts = [s, d];
        }
        setPoints(w.w.id, pts);
        renderHint = "immediate";
        break;
      }
      case "copySelection": {
        const a = action as Extract<DiagramAction, { type: "copySelection" }>;
        ops.push({
          type: "copySelection",
          ids: a.ids.map(stripPrefix),
          ...(a.targetDefinition ? { targetDefinition: a.targetDefinition } : {}),
          ...(a.dx !== undefined ? { dx: a.dx } : {}),
          ...(a.dy !== undefined ? { dy: a.dy } : {}),
        });
        renderHint = "immediate";
        break;
      }
      case "syncSubmodulePorts": {
        const a = action as Extract<DiagramAction, { type: "syncSubmodulePorts" }>;
        ops.push({
          type: "syncSubmodulePorts",
          definition: a.definition,
          ...(a.componentId ? { componentId: stripPrefix(a.componentId) } : {}),
        });
        renderHint = "immediate";
        break;
      }
      default:
        unresolved.push(`unsupported action '${action.type}'`);
    }
  }

  const plan = planPscadEditsOnSession(session, ops);
  unresolved.push(...plan.errors);
  return {
    edits: plan.edits,
    createdIds: plan.createdIds,
    unresolved,
    renderHint,
  };
}

export interface LocalPscadEditResult {
  edits: CstTextEdit[];
  createdIds: string[];
  renderHint: "none" | "immediate" | "debounced";
}

function sanitizeLocalId(raw: string, fallback = "comp"): string {
  const clean = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (!clean) return fallback;
  return /^[A-Za-z_]/.test(clean) ? clean : `${fallback}_${clean}`;
}

function allocateLocalIdentifier(docText: string, baseName: string, usedNames: Set<string>): string {
  const base = sanitizeLocalId(baseName, "comp");
  let idx = 1;
  while (usedNames.has(`${base}${idx}`) || docText.includes(`"${base}${idx}"`)) {
    idx++;
  }
  const chosen = `${base}${idx}`;
  usedNames.add(chosen);
  return chosen;
}

/**
 * CST-backed local PSCAD edit planner operating on a live {@link CstDocumentSession} (or raw text).
 *
 * Handles native PSCAD edits, empty-document scaffolding, error-isolated partial documents,
 * AND cross-language foreign drops (whenever `foreignInfo` is provided on `addComponent`)
 * without any LSP roundtrip. Returns `null` only for `pasteSubgraph` or foreign drops that
 * lack `foreignInfo` and require workspace symbol lookup.
 */
export function tryPlanPscadLocalEdits(
  textOrSession: string | CstDocumentSession,
  actions: ReadonlyArray<DiagramAction>,
  options?: { uri?: string | undefined; className?: string | undefined },
): LocalPscadEditResult | null {
  if (!actions || actions.length === 0) return null;

  const providedSession = typeof textOrSession === "string" ? null : textOrSession;
  const text = providedSession ? providedSession.text : (textOrSession as string);
  let session = providedSession ?? createPscadCstSession(text, options?.uri);
  const ownsInitialSession = !providedSession;
  let scaffoldSession: CstDocumentSession | null = null;

  try {
    const hasAddComponent = actions.some((a) => a.type === "addComponent" || a.type === "pasteSubgraph");
    const hasSchematic =
      session.rootNode !== null &&
      CstXmlAdapter.findElements(session.rootNode, session.text, (_n, tag) => tag.toLowerCase() === "schematic")
        .length > 0;

    let workingText = text;
    let didScaffold = false;
    if (hasAddComponent && !hasSchematic) {
      const rawUri = options?.uri ?? "Main.pscx";
      const base =
        rawUri
          .split("/")
          .pop()
          ?.replace(/\.[^.]+$/, "")
          .replace(/[^A-Za-z0-9_]/g, "_") || "Main";
      const projName = /^[A-Za-z_]/.test(base) ? base : `P_${base}`;
      workingText = [
        `<project name="${projName}" version="5.0.2">`,
        `  <definitions>`,
        `    <Definition name="Main" classid="UserCmpDefn">`,
        `      <schematic>`,
        `      </schematic>`,
        `    </Definition>`,
        `  </definitions>`,
        `</project>`,
        "",
      ].join("\n");
      didScaffold = true;
      scaffoldSession = createPscadCstSession(workingText, options?.uri);
      session = scaffoldSession;
    }

    const localDefNames = new Set<string>();
    for (const defNode of CstXmlAdapter.findElements(
      session.rootNode,
      session.text,
      (_n, tag) => tag.toLowerCase() === "definition",
    )) {
      const defName = CstXmlAdapter.getAttribute(defNode, "name", session.text)?.value;
      if (defName) localDefNames.add(defName);
    }

    const activeSection = options?.className;
    const normalizedActions: DiagramAction[] = [];
    const foreignEdits: CstTextEdit[] = [];
    const dropBatchState = { usedNames: new Set<string>(), usedIds: new Set<number>() };

    for (const rawAction of actions) {
      let action =
        activeSection && !(rawAction as { section?: string }).section
          ? ({ ...rawAction, section: activeSection } as DiagramAction)
          : rawAction;

      if (action.type === "pasteSubgraph") {
        const pasteAct = action as Extract<DiagramAction, { type: "pasteSubgraph" }>;
        const hasForeignNode = (pasteAct.nodes ?? []).some((n) => {
          const stripped = n.className.replace(/^__LIB__:/, "").replace(/^PSCAD\./i, "");
          if (getMasterComponentSchema(stripped) || stripped === "master:bus" || stripped === "Bus") return false;
          const shortName = stripped.includes(":") ? stripped.split(":").pop()! : stripped;
          return !(
            stripped.startsWith("master:") ||
            localDefNames.has(stripped) ||
            localDefNames.has(shortName) ||
            !stripped.includes(".")
          );
        });
        if (hasForeignNode) return null;
      }

      if (action.type === "addComponent") {
        const addAct = action as Extract<DiagramAction, { type: "addComponent" }>;
        const stripped = addAct.className.replace(/^__LIB__:/, "").replace(/^PSCAD\./i, "");
        const nativeSchema = getMasterComponentSchema(stripped);
        if (nativeSchema) {
          action = { ...addAct, className: nativeSchema.className };
        } else if (addAct.foreignInfo) {
          const dropEdits = buildPscadComponentDropEdits({
            docText: workingText,
            session,
            info: addAct.foreignInfo,
            x: addAct.x,
            y: addAct.y,
            instanceName: addAct.name,
            section: addAct.section,
            hasNativeSchema: false,
            schematicEndLine: 0,
            batchState: dropBatchState,
            sanitizeIdentifier: sanitizeLocalId,
            allocateUniqueIdentifier: (doc, base) => allocateLocalIdentifier(doc, base, dropBatchState.usedNames),
            allocateUniqueNumericId: (_root, seed) => seed,
          });
          if (dropEdits && dropEdits.length > 0) {
            foreignEdits.push(...dropEdits);
            continue;
          }
        } else {
          const shortName = stripped.includes(":") ? stripped.split(":").pop()! : stripped;
          const isNativeLocalOrMaster =
            stripped.startsWith("master:") ||
            localDefNames.has(stripped) ||
            localDefNames.has(shortName) ||
            !stripped.includes(".");
          if (!isNativeLocalOrMaster) {
            // Foreign cross-language symbol without pre-attached foreignInfo — defer to workspace lookup
            return null;
          }
          if (stripped !== addAct.className) {
            action = { ...addAct, className: stripped };
          }
        }
      }
      normalizedActions.push(action);
    }

    const planned =
      normalizedActions.length > 0
        ? planDiagramActionsOnSession(session, normalizedActions)
        : { edits: [], createdIds: [], unresolved: [], renderHint: "none" as const };

    const combinedEdits: CstTextEdit[] = [...planned.edits, ...foreignEdits];
    if (combinedEdits.length === 0) {
      return null;
    }

    const renderHint: "none" | "immediate" | "debounced" =
      foreignEdits.length > 0 || planned.renderHint === "immediate" ? "immediate" : planned.renderHint;

    if (didScaffold) {
      const wLines = workingText.split("\n");
      const toOff = (p: { line: number; character: number }) =>
        wLines.slice(0, p.line).reduce((acc, l) => acc + l.length + 1, 0) + p.character;
      let finalText = workingText;
      for (const ed of [...combinedEdits].sort((a, b) => toOff(b.range.start) - toOff(a.range.start))) {
        finalText = finalText.slice(0, toOff(ed.range.start)) + ed.newText + finalText.slice(toOff(ed.range.end));
      }
      const origLines = text.split("\n");
      const lastLine = Math.max(0, origLines.length - 1);
      const lastChar = origLines[lastLine]?.length ?? 0;
      return {
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: lastLine, character: lastChar } },
            newText: finalText,
          },
        ],
        createdIds: planned.createdIds,
        renderHint: "immediate",
      };
    }

    return {
      edits: combinedEdits,
      createdIds: planned.createdIds,
      renderHint,
    };
  } catch {
    return null;
  } finally {
    scaffoldSession?.dispose();
    if (ownsInitialSession && session !== scaffoldSession) {
      session.dispose();
    }
  }
}
