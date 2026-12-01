// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  deduplicateAndSort,
  getHostDocumentText,
  type ComponentPropertyData,
  type DiagramApplyEditsParams,
  type DiagramApplyEditsResult,
  type DiagramBackend,
  type DiagramBackendHost,
  type DiagramData,
  type DiagramDrillDownParams,
  type DiagramDrillDownResult,
  type DiagramEdge,
  type DiagramGetComponentPropertiesParams,
  type DiagramGetDataParams,
  type DiagramNode,
  type DiagramNodeData,
  type DiagramPalette,
  type DiagramPort,
  type PropertyFieldConfig,
} from "@modelscript/diagram/protocol";
import {
  CstDocumentSession,
  CstSessionCache,
  CstTransaction,
  CstXmlAdapter,
  encodeXmlAttrValue,
  type CstIncrementalParser,
  type CstTextEdit,
} from "@modelscript/dsl/unparser";
import { getOpenDriveWasmParser } from "./parser/wasm-loader.js";

export function createOpenDriveCstSession(text: string, uri = "file:///road.xodr"): CstDocumentSession {
  let parser: CstIncrementalParser | null = null;
  try {
    parser = getOpenDriveWasmParser() as unknown as CstIncrementalParser;
  } catch {
    parser = null;
  }
  return new CstDocumentSession({ uri, text, parser, xmlFallback: true });
}

/**
 * CST-backed OpenDRIVE (`.xodr`) diagram edit planner operating directly on a live
 * {@link CstDocumentSession}. Zero regex patching; error-tolerant against broken sibling XML.
 */
export function planOpenDriveEditsOnSession(
  session: CstDocumentSession,
  actions: ReadonlyArray<DiagramApplyEditsParams["actions"][number]>,
): { edits: CstTextEdit[]; spatialActions: DiagramApplyEditsParams["actions"]; hasStructural: boolean } {
  const text = session.text;
  const root = session.rootNode;
  const tx = new CstTransaction(session);
  const spatialActions: DiagramApplyEditsParams["actions"] = [];
  let hasStructural = false;

  const parseEntity = (id: string): { kind: "road" | "junction"; id: string } | null => {
    if (id.startsWith("road_")) return { kind: "road", id: id.slice(5) };
    if (id.startsWith("junc_")) return { kind: "junction", id: id.slice(5) };
    return null;
  };

  const allocatedIds = new Map<"road" | "junction", number>();
  const nextId = (tag: "road" | "junction"): string => {
    let maxId = allocatedIds.get(tag) ?? 0;
    if (maxId === 0 && root) {
      for (const el of CstXmlAdapter.findElements(root, text, (_n, t) => t.toLowerCase() === tag)) {
        const raw = CstXmlAdapter.getAttribute(el, "id", text)?.value ?? "0";
        const n = Number.parseInt(raw, 10);
        if (Number.isFinite(n) && n > maxId) maxId = n;
      }
    }
    const next = maxId + 1;
    allocatedIds.set(tag, next);
    return String(next);
  };

  const openDriveEl = root
    ? (CstXmlAdapter.findElements(root, text, (_n, t) => t.toLowerCase() === "opendrive")[0] ?? null)
    : null;

  for (const action of actions) {
    if (action.type === "move" || action.type === "resize" || action.type === "rotate" || action.type === "moveEdge") {
      spatialActions.push(action);
    } else if (action.type === "addComponent") {
      if (!openDriveEl) continue;
      const isJunc = /junction/i.test(action.className);
      if (isJunc) {
        const id = nextId("junction");
        const juncName = encodeXmlAttrValue(action.name || `Junction_${id}`);
        CstXmlAdapter.appendChild(tx, openDriveEl, `<junction id="${id}" name="${juncName}">\n  </junction>`);
      } else {
        const id = nextId("road");
        const roadName = encodeXmlAttrValue(action.name || `Road_${id}`);
        const snippet = [
          `<road name="${roadName}" length="100.0" id="${id}" junction="-1">`,
          `    <planView>`,
          `      <geometry s="0.0" x="${Math.round(action.x)}" y="${Math.round(action.y)}" hdg="0.0" length="100.0">`,
          `        <line/>`,
          `      </geometry>`,
          `    </planView>`,
          `    <lanes><laneSection s="0.0"><center><lane id="0" type="none" level="false"/></center></laneSection></lanes>`,
          `  </road>`,
        ].join("\n");
        CstXmlAdapter.appendChild(tx, openDriveEl, snippet);
      }
      hasStructural = true;
    } else if (action.type === "deleteComponents") {
      for (const rawName of action.names) {
        const ent = parseEntity(rawName);
        if (!ent || !root) continue;
        const el = CstXmlAdapter.findElementByAttr(root, text, "id", ent.id, ent.kind);
        if (el) {
          CstXmlAdapter.deleteElement(tx, el);
          hasStructural = true;
        }
      }
    } else if (action.type === "updateName") {
      const ent = parseEntity(action.oldName);
      if (ent && root) {
        const el = CstXmlAdapter.findElementByAttr(root, text, "id", ent.id, ent.kind);
        if (el && CstXmlAdapter.setAttribute(tx, el, "name", action.newName)) {
          hasStructural = true;
        }
      }
    } else if (action.type === "updateParameter" || action.type === "updateProperty") {
      const ent = parseEntity(action.name);
      const key = action.type === "updateParameter" ? action.parameter : action.key;
      if (ent && root) {
        const el = CstXmlAdapter.findElementByAttr(root, text, "id", ent.id, ent.kind);
        if (el) {
          CstXmlAdapter.setAttribute(tx, el, key, String(action.value ?? ""));
        }
      }
    } else if (action.type === "connect" || action.type === "reconnect") {
      const srcId = action.type === "connect" ? action.source : action.newSource;
      const dstId = action.type === "connect" ? action.target : action.newTarget;
      const src = parseEntity(srcId);
      const dst = parseEntity(dstId);
      if (src?.kind === "road" && dst?.kind === "road" && root) {
        const roadEl = CstXmlAdapter.findElementByAttr(root, text, "id", src.id, "road");
        if (roadEl) {
          const linkEl = CstXmlAdapter.getChildElements(roadEl).find(
            (c) => (CstXmlAdapter.getTagName(c, text) ?? "").toLowerCase() === "link",
          );
          const succTag = `<successor elementType="road" elementId="${encodeXmlAttrValue(dst.id)}" contactPoint="start"/>`;
          if (linkEl) {
            const existingSucc = CstXmlAdapter.getChildElements(linkEl).find(
              (c) => (CstXmlAdapter.getTagName(c, text) ?? "").toLowerCase() === "successor",
            );
            if (existingSucc) {
              CstXmlAdapter.setAttribute(tx, existingSucc, "elementType", "road");
              CstXmlAdapter.setAttribute(tx, existingSucc, "elementId", dst.id);
              CstXmlAdapter.setAttribute(tx, existingSucc, "contactPoint", "start");
            } else {
              CstXmlAdapter.appendChild(tx, linkEl, succTag);
            }
          } else {
            CstXmlAdapter.appendChild(tx, roadEl, `<link>\n      ${succTag}\n    </link>`);
          }
          hasStructural = true;
        }
      }
    } else if (action.type === "disconnect") {
      const src = parseEntity(action.source);
      const dst = parseEntity(action.target);
      if (src?.kind === "road" && dst?.kind === "road" && root) {
        const roadEl = CstXmlAdapter.findElementByAttr(root, text, "id", src.id, "road");
        const linkEl = roadEl
          ? CstXmlAdapter.getChildElements(roadEl).find(
              (c) => (CstXmlAdapter.getTagName(c, text) ?? "").toLowerCase() === "link",
            )
          : undefined;
        if (linkEl) {
          for (const child of CstXmlAdapter.getChildElements(linkEl)) {
            if (
              (CstXmlAdapter.getTagName(child, text) ?? "").toLowerCase() === "successor" &&
              CstXmlAdapter.getAttribute(child, "elementId", text)?.value === dst.id
            ) {
              CstXmlAdapter.deleteElement(tx, child);
              hasStructural = true;
            }
          }
        }
      }
    }
  }

  return { edits: tx.commit().edits, spatialActions, hasStructural };
}

export function planOpenDriveEdits(
  text: string,
  actions: ReadonlyArray<DiagramApplyEditsParams["actions"][number]>,
  uri = "file:///road.xodr",
): { edits: CstTextEdit[]; spatialActions: DiagramApplyEditsParams["actions"]; hasStructural: boolean } {
  const session = createOpenDriveCstSession(text, uri);
  try {
    return planOpenDriveEditsOnSession(session, actions);
  } finally {
    session.dispose();
  }
}

const OPENDRIVE_PORT_GROUPS: Record<string, { position: string; zIndex: number }> = {
  in: { position: "left", zIndex: 10 },
  out: { position: "right", zIndex: 10 },
  inout: { position: "left", zIndex: 10 },
};

function buildOpenDrivePort(
  id: string,
  group: "in" | "out" | "inout",
  direction: "in" | "out" | "inout",
  x: number,
  y: number,
  angle: number,
  stroke: string,
): DiagramPort {
  const isOut = direction === "out";
  return {
    id,
    group,
    direction,
    args: { x, y, angle },
    markup: {
      tagName: "circle",
      attrs: {
        r: 4,
        fill: isOut ? stroke : "#ffffff",
        stroke: isOut ? "#ffffff" : stroke,
        "stroke-width": 1.5,
      },
    },
  };
}

function buildOpenDriveNode(opts: {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  headerText: string;
  labelText: string;
  sublabelText?: string;
  stroke: string;
  ports: DiagramPort[];
  data: DiagramNodeData;
}): DiagramNode {
  const children: NonNullable<Extract<DiagramNode["markup"], { tagName: string }>["children"]> = [
    {
      tagName: "rect",
      selector: "body",
      attrs: {
        width: opts.width,
        height: opts.height,
        rx: 6,
        ry: 6,
        fill: "#ffffff",
        stroke: opts.stroke,
        "stroke-width": 2,
      },
    },
    {
      tagName: "text",
      selector: "header",
      textContent: opts.headerText,
      attrs: {
        x: opts.width / 2,
        y: 18,
        "text-anchor": "middle",
        fill: opts.stroke,
        "font-size": 9,
        "font-weight": 600,
      },
    },
    {
      tagName: "text",
      selector: "label",
      textContent: opts.labelText,
      attrs: {
        x: opts.width / 2,
        y: Math.round(opts.height / 2),
        "text-anchor": "middle",
        fill: "#0f172a",
        "font-size": 13,
        "font-weight": 700,
      },
    },
  ];
  if (opts.sublabelText) {
    children.push({
      tagName: "text",
      selector: "sublabel",
      textContent: opts.sublabelText,
      attrs: {
        x: opts.width / 2,
        y: Math.round(opts.height / 2) + 18,
        "text-anchor": "middle",
        fill: "#64748b",
        "font-size": 10,
      },
    });
  }

  return {
    id: opts.id,
    shape: "rect",
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
    angle: 0,
    opacity: 1,
    zIndex: 2,
    ports: {
      groups: OPENDRIVE_PORT_GROUPS,
      items: opts.ports,
    },
    attrs: {
      body: {
        fill: "#ffffff",
        stroke: opts.stroke,
        strokeWidth: 2,
        rx: 6,
        ry: 6,
      },
      header: {
        text: opts.headerText,
        fill: opts.stroke,
        fontSize: 9,
        fontWeight: "600",
      },
      label: {
        text: opts.labelText,
        fill: "#0f172a",
        fontSize: 13,
        fontWeight: "bold",
      },
      ...(opts.sublabelText
        ? {
            sublabel: {
              text: opts.sublabelText,
              fill: "#64748b",
              fontSize: 10,
            },
          }
        : {}),
    },
    markup: {
      tagName: "g",
      children,
    },
    data: opts.data,
  };
}

function buildOpenDriveEdge(opts: {
  id: string;
  sourceCell: string;
  sourcePort: string;
  targetCell: string;
  targetPort: string;
  stroke: string;
  kind: string;
  dashed?: boolean;
}): DiagramEdge {
  return {
    id: opts.id,
    source: {
      cell: opts.sourceCell,
      port: opts.sourcePort,
      anchor: opts.sourcePort === "start" || opts.sourcePort === "in" ? "left" : "right",
      connectionPoint: { name: "boundary" },
    },
    target: {
      cell: opts.targetCell,
      port: opts.targetPort,
      anchor: opts.targetPort === "end" || opts.targetPort === "out" ? "right" : "left",
      connectionPoint: { name: "boundary" },
    },
    zIndex: 1,
    router: "port-orthogonal-astar",
    attrs: {
      line: {
        stroke: opts.stroke,
        strokeWidth: 2,
        ...(opts.dashed ? { strokeDasharray: "5 3" } : {}),
        targetMarker: { name: "classic", width: 8, height: 6 },
        "vector-effect": "non-scaling-stroke",
        "pointer-events": "stroke",
      },
    },
    data: { kind: opts.kind },
  };
}

export function createOpenDriveDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  const sessionCache = new CstSessionCache(16);
  const readOpenDriveSource = async (targetUri: string): Promise<string | null> => {
    const memText = getHostDocumentText(backends, targetUri);
    if (typeof memText === "string") return memText;
    try {
      const fs = await import("node:fs");
      const { fileURLToPath } = await import("node:url");
      const filePath = targetUri.startsWith("file://") ? fileURLToPath(targetUri) : targetUri;
      if (fs.existsSync(filePath)) {
        return fs.readFileSync(filePath, "utf-8");
      }
    } catch {
      // ignore
    }
    return null;
  };

  const opendriveBackend: DiagramBackend = {
    async getData(params: DiagramGetDataParams): Promise<DiagramData | null> {
      const text = params.documentText ?? (await readOpenDriveSource(params.uri));
      if (!text) return null;
      const { parseOpenDrive } = await import("./parser/index.js");
      const doc = parseOpenDrive(text);

      const nodes: DiagramNode[] = [];
      const edges: DiagramEdge[] = [];
      const nodeIds = new Set<string>();

      let row = 0;
      let col = 0;
      const nextGridPos = (): { x: number; y: number } => {
        const x = 50 + col * 260;
        const y = 50 + row * 160;
        col++;
        if (col > 3) {
          col = 0;
          row++;
        }
        return { x, y };
      };

      for (const road of doc.roads) {
        const roadName = road.name ? `${road.name} (#${road.id})` : `Road ${road.id}`;
        const { x, y } = nextGridPos();
        const width = 220;
        const height = 100;
        const stroke = "#0284c7";
        const nodeId = `road_${road.id}`;
        nodeIds.add(nodeId);

        nodes.push(
          buildOpenDriveNode({
            id: nodeId,
            x,
            y,
            width,
            height,
            headerText: "«road»",
            labelText: roadName,
            sublabelText: `${road.length.toFixed(1)} m`,
            stroke,
            ports: [
              buildOpenDrivePort("start", "in", "inout", 0, Math.round(height / 2), 180, stroke),
              buildOpenDrivePort("end", "out", "inout", width, Math.round(height / 2), 0, stroke),
            ],
            data: {
              kind: "road",
              roadId: road.id,
              length: road.length,
              junction: road.junction,
              segmentsCount: road.planView.length,
              lanesCount: road.lanes.laneSections.length,
              signalsCount: road.signals.length,
            },
          }),
        );
      }

      for (const junc of doc.junctions) {
        const { x, y } = nextGridPos();
        const width = 180;
        const height = 80;
        const stroke = "#d97706";
        const nodeId = `junc_${junc.id}`;
        nodeIds.add(nodeId);

        nodes.push(
          buildOpenDriveNode({
            id: nodeId,
            x,
            y,
            width,
            height,
            headerText: "«junction»",
            labelText: `Junction ${junc.name ?? junc.id}`,
            sublabelText: `${junc.connections.length} connections`,
            stroke,
            ports: [buildOpenDrivePort("junc_port", "in", "inout", 0, Math.round(height / 2), 180, stroke)],
            data: {
              kind: "junction",
              junctionId: junc.id,
              connectionsCount: junc.connections.length,
            },
          }),
        );
      }

      for (const road of doc.roads) {
        if (road.link?.successor?.elementType === "road") {
          const sourceCell = `road_${road.id}`;
          const targetCell = `road_${road.link.successor.elementId}`;
          if (nodeIds.has(sourceCell) && nodeIds.has(targetCell)) {
            edges.push(
              buildOpenDriveEdge({
                id: `edge_${road.id}_succ_${road.link.successor.elementId}`,
                sourceCell,
                sourcePort: "end",
                targetCell,
                targetPort: road.link.successor.contactPoint === "end" ? "end" : "start",
                stroke: "#0284c7",
                kind: "connection",
              }),
            );
          }
        }
      }

      for (const junc of doc.junctions) {
        for (const conn of junc.connections) {
          const sourceCell = `road_${conn.incomingRoad}`;
          const targetCell = `road_${conn.connectingRoad}`;
          if (nodeIds.has(sourceCell) && nodeIds.has(targetCell)) {
            edges.push(
              buildOpenDriveEdge({
                id: `conn_${junc.id}_${conn.id}`,
                sourceCell,
                sourcePort: "end",
                targetCell,
                targetPort: conn.contactPoint === "end" ? "end" : "start",
                stroke: "#d97706",
                kind: "junction_connection",
                dashed: true,
              }),
            );
          }
        }
      }

      return {
        nodes,
        edges,
        coordinateSystem: null,
        diagramBackground: null,
      };
    },

    async getComponentProperties(params: DiagramGetComponentPropertiesParams): Promise<ComponentPropertyData | null> {
      const text = await readOpenDriveSource(params.uri);
      if (!text) return null;
      const { parseOpenDrive } = await import("./parser/index.js");
      const doc = parseOpenDrive(text);
      const rawComp = params.componentName || "";
      const rawId = rawComp.startsWith("road_")
        ? rawComp.slice(5)
        : rawComp.startsWith("junc_")
          ? rawComp.slice(5)
          : rawComp;

      const road = doc.roads.find((r) => r.id === rawId || r.name === rawId);
      if (road) {
        const parameters: ComponentPropertyData["parameters"] = [
          { name: "id", value: road.id, group: "General" },
          { name: "length", value: String(road.length), group: "Geometry" },
          { name: "junction", value: road.junction, group: "Topology" },
          { name: "segments", value: String(road.planView.length), group: "Geometry" },
          { name: "signals", value: String(road.signals.length), group: "Equipment" },
        ];
        const fields: PropertyFieldConfig[] = [
          { key: "id", label: "Road ID", kind: "string", defaultValue: road.id },
          { key: "length", label: "Length (m)", kind: "number", defaultValue: road.length },
          { key: "junction", label: "Junction ID", kind: "string", defaultValue: road.junction },
        ];
        return {
          classKind: "road",
          className: "Road",
          name: road.name ?? `Road_${road.id}`,
          description: `OpenDRIVE Road (${road.name ?? road.id}, length=${road.length}m)`,
          parameters,
          schema: {
            title: `Road: ${road.name ?? road.id}`,
            tabs: [
              { id: "general", label: "Road Properties", groups: [{ id: "main", label: "Configuration", fields }] },
            ],
          },
          values: { id: road.id, length: road.length, junction: road.junction },
        };
      }

      const junc = doc.junctions.find((j) => j.id === rawId || j.name === rawId);
      if (junc) {
        const parameters: ComponentPropertyData["parameters"] = [
          { name: "id", value: junc.id, group: "General" },
          { name: "connections", value: String(junc.connections.length), group: "Topology" },
        ];
        const fields: PropertyFieldConfig[] = [
          { key: "id", label: "Junction ID", kind: "string", defaultValue: junc.id },
          { key: "connections", label: "Connection Count", kind: "number", defaultValue: junc.connections.length },
        ];
        return {
          classKind: "junction",
          className: "Junction",
          name: junc.name ?? `Junction_${junc.id}`,
          description: `OpenDRIVE Junction (${junc.name ?? junc.id})`,
          parameters,
          schema: {
            title: `Junction: ${junc.name ?? junc.id}`,
            tabs: [
              {
                id: "general",
                label: "Junction Properties",
                groups: [{ id: "main", label: "Configuration", fields }],
              },
            ],
          },
          values: { id: junc.id, connections: junc.connections.length },
        };
      }
      return null;
    },

    async drillDown(params: DiagramDrillDownParams): Promise<DiagramDrillDownResult | null> {
      const text = await readOpenDriveSource(params.uri);
      if (!text) return null;
      const { parseOpenDrive } = await import("./parser/index.js");
      const doc = parseOpenDrive(text);
      const targetName = params.className || params.componentName || params.nodeId || "";
      const rawId = targetName.startsWith("road_") ? targetName.slice(5) : targetName;
      const road = doc.roads.find((r) => r.id === rawId || r.name === rawId);
      if (!road) return null;

      const geomStroke = "#10b981";
      const geomWidth = 150;
      const geomHeight = 70;
      const nodes: DiagramNode[] = road.planView.map((geom, idx) =>
        buildOpenDriveNode({
          id: `geom_${idx}`,
          x: 50 + idx * 180,
          y: 100,
          width: geomWidth,
          height: geomHeight,
          headerText: `«${geom.type}»`,
          labelText: `${geom.type.toUpperCase()} [${geom.length.toFixed(1)}m]`,
          sublabelText: `s=${geom.s.toFixed(1)}m`,
          stroke: geomStroke,
          ports: [
            buildOpenDrivePort("in", "in", "in", 0, Math.round(geomHeight / 2), 180, geomStroke),
            buildOpenDrivePort("out", "out", "out", geomWidth, Math.round(geomHeight / 2), 0, geomStroke),
          ],
          data: { kind: geom.type, ...geom },
        }),
      );

      const edges: DiagramEdge[] = [];
      for (let i = 0; i < nodes.length - 1; i++) {
        edges.push(
          buildOpenDriveEdge({
            id: `geom_flow_${i}_${i + 1}`,
            sourceCell: `geom_${i}`,
            sourcePort: "out",
            targetCell: `geom_${i + 1}`,
            targetPort: "in",
            stroke: geomStroke,
            kind: "geometry_flow",
          }),
        );
      }

      return {
        data: {
          nodes,
          edges,
          coordinateSystem: null,
          diagramBackground: null,
        },
        breadcrumbs: [{ id: road.id, label: road.name ?? `Road ${road.id}`, uri: params.uri }],
        targetUri: params.uri,
        targetClassName: road.name ?? road.id,
      };
    },

    async applyEdits(params: DiagramApplyEditsParams): Promise<DiagramApplyEditsResult> {
      const text = await readOpenDriveSource(params.uri);
      if (!text) {
        return backends.applyEdits
          ? await backends.applyEdits(params)
          : { seq: params.seq, edits: [], renderHint: "none" };
      }

      const session = sessionCache.getOrUpdate(params.uri, text, () => createOpenDriveCstSession(text, params.uri));
      const { edits, spatialActions, hasStructural } = planOpenDriveEditsOnSession(session, params.actions);

      if (spatialActions.length > 0 && backends.applyEdits) {
        const genericRes = await backends.applyEdits({ ...params, actions: spatialActions });
        if (genericRes?.edits?.length) {
          edits.push(...genericRes.edits);
        }
        return {
          seq: params.seq,
          edits: deduplicateAndSort(edits),
          sidecarContent: genericRes?.sidecarContent,
          renderHint: hasStructural ? "immediate" : (genericRes?.renderHint ?? "none"),
        };
      }

      return {
        seq: params.seq,
        edits: deduplicateAndSort(edits),
        renderHint: hasStructural ? "immediate" : "none",
      };
    },

    async getPalette(): Promise<DiagramPalette> {
      return {
        categories: [
          {
            name: "Roadway Entities",
            items: [
              { className: "Road", label: "Road", description: "OpenDRIVE road segment" },
              { className: "Junction", label: "Junction", description: "OpenDRIVE road junction" },
            ],
          },
          {
            name: "Geometry Elements",
            items: [
              { className: "Line", label: "Line", description: "Straight road segment" },
              { className: "Spiral", label: "Spiral (Clothoid)", description: "Transition spiral curve" },
              { className: "Arc", label: "Arc", description: "Circular road curve" },
              { className: "Poly3", label: "Cubic Polynomial", description: "Polynomial curve" },
            ],
          },
        ],
      };
    },
  };
  return opendriveBackend as DiagramBackend;
}
