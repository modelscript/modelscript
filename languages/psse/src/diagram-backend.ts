// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getHostDocumentText,
  type ComponentPropertyData,
  type DiagramApplyEditsParams,
  type DiagramApplyEditsResult,
  type DiagramBackend,
  type DiagramBackendHost,
  type DiagramData,
  type DiagramGetComponentPropertiesParams,
  type DiagramGetDataParams,
  type DiagramPalette,
  type PropertyFieldConfig,
  type PropertyTabConfig,
  type DiagramTextEdit as TextEdit,
} from "@modelscript/diagram/protocol";
import { buildPsseDiagram } from "@modelscript/diagram/psse-diagram-builder";
import {
  applySldLayoutToCase,
  parsePsseSld,
  sldToDiagramGraph,
  upsertSldLayoutEdit,
  type PsseSldLayoutEdit,
} from "@modelscript/diagram/psse-sld-parser";
import { CstSessionCache } from "@modelscript/dsl/unparser";
import { globalLibraryRegistry } from "@modelscript/runtime";
import {
  addPsseDiagramComponent,
  applyPsseDiagramWriteback,
  connectPsseDiagramBuses,
  createPsseCstSession,
  deletePsseDiagramComponents,
  disconnectPsseDiagramBuses,
  planPsseOptimisticEditsOnSession,
  planPsseStructuralEditsOnSession,
} from "./lsp.js";
import { isLikelyDyrContent, parseDyr } from "./parser/dyr-parser.js";
import { parseRaw } from "./parser/raw-parser.js";
import { ensurePsseWasmParser } from "./parser/wasm-loader.js";
import { resolveDyrModelSchema } from "./schema/index.js";
import { solvePowerFlow } from "./solver/ac-powerflow.js";

let cachedNodeFsAndUrl:
  { fs: typeof import("node:fs"); fileURLToPath: typeof import("node:url").fileURLToPath } | null | undefined;

async function getNodeFsAndUrl(): Promise<{
  fs: typeof import("node:fs");
  fileURLToPath: typeof import("node:url").fileURLToPath;
} | null> {
  if (cachedNodeFsAndUrl !== undefined) return cachedNodeFsAndUrl;
  try {
    const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown } | undefined)?.getBuiltinModule;
    if (typeof getBuiltin === "function") {
      const fs = getBuiltin("node:fs") as typeof import("node:fs") | undefined;
      const urlMod = getBuiltin("node:url") as typeof import("node:url") | undefined;
      if (fs && urlMod) {
        cachedNodeFsAndUrl = { fs, fileURLToPath: urlMod.fileURLToPath };
        return cachedNodeFsAndUrl;
      }
    }
    const fs = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    cachedNodeFsAndUrl = { fs, fileURLToPath };
  } catch {
    cachedNodeFsAndUrl = null;
  }
  return cachedNodeFsAndUrl;
}

function getUnifiedIndexFromDeps(backends: DiagramBackendHost): unknown {
  return (
    backends.getUnifiedIndex?.() ??
    backends.generic?.deps?.getUnifiedIndex?.() ??
    backends.modelica?.deps?.getUnifiedIndex?.()
  );
}

function numField(key: string, label: string, value: number, unit?: string): PropertyFieldConfig {
  return {
    key,
    label,
    kind: "number",
    defaultValue: value,
    unit,
  };
}

function strField(key: string, label: string, value: string): PropertyFieldConfig {
  return {
    key,
    label,
    kind: "string",
    defaultValue: value,
  };
}

function buildPropertyResponse(
  className: string,
  name: string,
  description: string,
  groups: Array<{ id: string; label: string; fields: PropertyFieldConfig[] }>,
  values: Record<string, unknown>,
): ComponentPropertyData {
  const parameters: ComponentPropertyData["parameters"] = [];
  for (const g of groups) {
    for (const f of g.fields) {
      const val = values[f.key];
      parameters.push({
        name: f.key,
        localizedName: f.label,
        value: val !== undefined ? String(val) : "",
        defaultValue: f.defaultValue !== undefined ? String(f.defaultValue) : undefined,
        unit: f.unit,
        tab: "Parameters",
        group: g.label,
      });
    }
  }
  const tabs: PropertyTabConfig[] = [{ id: "parameters", label: "Parameters", groups }];
  return {
    className,
    name,
    description,
    parameters,
    values,
    schema: { title: `${className}: ${name}`, tabs },
  };
}

/**
 * First-class bidirectional LSP `DiagramBackend` for PSS/E `.raw` / `.dyr` models.
 */
export function createPsseDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  const sessionCache = new CstSessionCache(16);
  const sldCache = new Map<string, string>();

  const deriveSldUri = (uri: string): string => {
    if (/\.(sld|drw)$/i.test(uri)) return uri;
    if (/\.(raw|dyr)$/i.test(uri)) return uri.replace(/\.(raw|dyr)$/i, ".sld");
    return `${uri}.sld`;
  };

  const resolveCrossLanguageComponentDrop = (
    ...args: unknown[]
  ): { sourceLanguage?: string; className?: string } | null =>
    (backends.crossLanguageDrop?.resolveCrossLanguageComponentDrop?.(...args) as
      { sourceLanguage?: string; className?: string } | null | undefined) ?? null;

  const readPsseSource = async (targetUri: string, overrideText?: string): Promise<string | null> => {
    if (typeof overrideText === "string") return overrideText;
    const memText = getHostDocumentText(backends, targetUri);
    if (typeof memText === "string") return memText;
    try {
      const node = await getNodeFsAndUrl();
      if (!node) return null;
      const filePath = targetUri.startsWith("file://") ? node.fileURLToPath(targetUri) : targetUri;
      if (node.fs.existsSync(filePath)) {
        return node.fs.readFileSync(filePath, "utf-8");
      }
    } catch {
      // ignore fs lookup failures
    }
    return null;
  };

  const readSldSidecar = async (sldUri: string, sidecarOverride?: string): Promise<string | null> => {
    if (typeof sidecarOverride === "string") return sidecarOverride;
    const memText = getHostDocumentText(backends, sldUri);
    if (typeof memText === "string") return memText;
    const cached = sldCache.get(sldUri);
    if (typeof cached === "string") return cached;
    try {
      const node = await getNodeFsAndUrl();
      if (!node) return null;
      const filePath = sldUri.startsWith("file://") ? node.fileURLToPath(sldUri) : sldUri;
      if (node.fs.existsSync(filePath)) {
        const diskText = node.fs.readFileSync(filePath, "utf-8");
        sldCache.set(sldUri, diskText);
        return diskText;
      }
    } catch {
      // ignore fs lookup failures
    }
    return null;
  };

  const writeSldToDiskIfExists = async (sldUri: string, content: string): Promise<void> => {
    if (!sldUri.startsWith("file://")) return;
    try {
      const node = await getNodeFsAndUrl();
      if (!node) return;
      const filePath = node.fileURLToPath(sldUri);
      if (node.fs.existsSync(filePath)) {
        node.fs.writeFileSync(filePath, content, "utf-8");
      }
    } catch {
      // ignore unwritable fs paths
    }
  };

  const computeMinimalPsseTextEdits = async (before: string, after: string): Promise<TextEdit[]> => {
    if (before === after) return [];
    const oldLines = before.split("\n");
    const newLines = after.split("\n");

    if (oldLines.length === newLines.length) {
      const edits: TextEdit[] = [];
      for (let i = 0; i < oldLines.length; i++) {
        if (oldLines[i] !== newLines[i]) {
          edits.push({
            range: {
              start: { line: i, character: 0 },
              end: { line: i, character: oldLines[i]!.length },
            },
            newText: newLines[i]!,
          });
        }
      }
      if (edits.length > 0) return edits;
    }

    let prefix = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;

    let oldSuffix = oldLines.length;
    let newSuffix = newLines.length;
    while (oldSuffix > prefix && newSuffix > prefix && oldLines[oldSuffix - 1] === newLines[newSuffix - 1]) {
      oldSuffix--;
      newSuffix--;
    }

    // Pure insertion (0 old lines replaced)
    if (oldSuffix === prefix) {
      const inserted = newLines.slice(prefix, newSuffix).join("\n");
      if (prefix < oldLines.length) {
        return [
          {
            range: {
              start: { line: prefix, character: 0 },
              end: { line: prefix, character: 0 },
            },
            newText: `${inserted}\n`,
          },
        ];
      }
      const lastLine = Math.max(0, oldLines.length - 1);
      const lastChar = oldLines[lastLine]?.length ?? 0;
      return [
        {
          range: {
            start: { line: lastLine, character: lastChar },
            end: { line: lastLine, character: lastChar },
          },
          newText: `\n${inserted}`,
        },
      ];
    }

    // Pure deletion (0 new lines inserted)
    if (newSuffix === prefix) {
      if (oldSuffix < oldLines.length) {
        return [
          {
            range: {
              start: { line: prefix, character: 0 },
              end: { line: oldSuffix, character: 0 },
            },
            newText: "",
          },
        ];
      }
      if (prefix > 0) {
        const prevLine = prefix - 1;
        const lastLine = oldSuffix - 1;
        return [
          {
            range: {
              start: { line: prevLine, character: oldLines[prevLine]!.length },
              end: { line: lastLine, character: oldLines[lastLine]!.length },
            },
            newText: "",
          },
        ];
      }
    }

    // General replacement of oldLines[prefix..oldSuffix-1] with newLines[prefix..newSuffix-1]
    const lastOldLine = oldSuffix - 1;
    return [
      {
        range: {
          start: { line: prefix, character: 0 },
          end: { line: lastOldLine, character: oldLines[lastOldLine]!.length },
        },
        newText: newLines.slice(prefix, newSuffix).join("\n"),
      },
    ];
  };

  return {
    async getData(params: DiagramGetDataParams): Promise<DiagramData | null> {
      try {
        await ensurePsseWasmParser();
        const lowerUri = params.uri.toLowerCase();
        const isSldUri = lowerUri.endsWith(".sld") || lowerUri.endsWith(".drw");
        const text = await readPsseSource(params.uri, params.documentText);
        if (!text) return null;

        if (isSldUri) {
          sldCache.set(params.uri, text);
          const sldDrawing = parsePsseSld(text);
          const companionRawUri = params.uri.replace(/\.(sld|drw)$/i, ".raw");
          const rawText = await readPsseSource(companionRawUri);
          if (rawText) {
            const parsed = parseRaw(rawText);
            applySldLayoutToCase(parsed as unknown as Parameters<typeof applySldLayoutToCase>[0], sldDrawing);
            let pf: unknown;
            if (parsed.buses.size > 0 && parsed.buses.size <= 500) {
              try {
                pf = solvePowerFlow(parsed);
              } catch {
                pf = undefined;
              }
            }
            const hasGeo = Boolean(parsed.substations?.some((s) => Boolean(s.lati || s.long)));
            const graph = buildPsseDiagram(
              parsed as Parameters<typeof buildPsseDiagram>[0],
              pf as Parameters<typeof buildPsseDiagram>[1],
              {
                ...params.psseOptions,
                layoutMode: params.psseOptions?.layoutMode ?? (hasGeo ? "geographic" : "auto"),
              },
            );
            return {
              nodes: graph.cells.filter((c) => c.shape !== "edge") as unknown as DiagramData["nodes"],
              edges: graph.cells.filter((c) => c.shape === "edge") as unknown as DiagramData["edges"],
              coordinateSystem: null,
              diagramBackground: null,
              metadata: {
                title: graph.title,
                title1: parsed.title1,
                title2: parsed.title2,
                busCount: parsed.buses.size,
                branchCount: parsed.branches.length,
                transformerCount: parsed.transformers.length,
                sidecarUri: params.uri,
              },
              cells: graph.cells,
            } as DiagramData;
          }

          const sldGraph = sldToDiagramGraph(sldDrawing);
          return {
            nodes: sldGraph.cells.filter((c) => c.shape !== "edge") as unknown as DiagramData["nodes"],
            edges: sldGraph.cells.filter((c) => c.shape === "edge") as unknown as DiagramData["edges"],
            coordinateSystem: null,
            diagramBackground: null,
            metadata: {
              title: sldGraph.title,
              busCount: sldDrawing.buses.size,
              branchCount: sldDrawing.branches.length,
              sidecarUri: params.uri,
            },
            cells: sldGraph.cells,
          } as DiagramData;
        }

        if (lowerUri.endsWith(".dyr") || isLikelyDyrContent(text)) {
          const dyr = parseDyr(text);
          if (dyr.records.length > 0) {
            const buses = new Map<
              number,
              { i: number; name: string; baseKv: number; ide: 1 | 2 | 3 | 4; vm: number }
            >();
            const generators: Array<{ i: number; id: string; pg: number; qg: number; stat: 0 | 1 }> = [];
            const dyrMetaByTempId = new Map<string, { canonicalId: string; model: string; id: string; ibus: number }>();
            dyr.records.forEach((rec, idx) => {
              if (!buses.has(rec.ibus)) {
                buses.set(rec.ibus, {
                  i: rec.ibus,
                  name: `BUS ${rec.ibus}`,
                  baseKv: 138,
                  ide: 2,
                  vm: 1.0,
                });
              }
              const idClean = rec.id.trim() || "1";
              const tempGenId = `DYRTAG_${idx}_${rec.model}_${idClean}`;
              const tempCellId = `gen_${rec.ibus}_${tempGenId}`;
              const canonicalId = `dyr_${rec.ibus}_${idClean}_${rec.model}`;
              dyrMetaByTempId.set(tempCellId, { canonicalId, model: rec.model, id: idClean, ibus: rec.ibus });
              generators.push({
                i: rec.ibus,
                id: tempGenId,
                pg: rec.con[0] ?? 0,
                qg: 0,
                stat: 1,
              });
            });
            const dyrGraph = buildPsseDiagram({
              title1: "PSS/E Dynamic Equipment Models (.dyr)",
              buses,
              branches: [],
              generators,
            });
            for (const cell of dyrGraph.cells) {
              const meta = dyrMetaByTempId.get(cell.id);
              if (meta) {
                cell.id = meta.canonicalId;
                cell.label = `${meta.model} ${meta.id} · ${((cell.data?.["pGen"] as number | undefined) ?? 0).toFixed(1)}`;
                if (cell.data) {
                  cell.data["dyrModel"] = meta.model;
                  cell.data["dyrId"] = meta.id;
                }
                if (cell.properties) {
                  cell.properties.className = `PSS/E.${meta.model}`;
                  cell.properties.name = `${meta.model} ${meta.ibus}:${meta.id}`;
                }
              } else if (
                cell.shape === "edge" &&
                cell.source &&
                typeof cell.source === "object" &&
                "cell" in cell.source
              ) {
                const srcMeta = dyrMetaByTempId.get(cell.source.cell);
                if (srcMeta) {
                  cell.source = { ...cell.source, cell: srcMeta.canonicalId };
                  cell.id = `wire_${srcMeta.canonicalId}_to_bus_${srcMeta.ibus}`;
                }
              }
            }
            return {
              nodes: dyrGraph.cells.filter((c) => c.shape !== "edge") as unknown as DiagramData["nodes"],
              edges: dyrGraph.cells.filter((c) => c.shape === "edge") as unknown as DiagramData["edges"],
              coordinateSystem: null,
              diagramBackground: null,
              metadata: { title: dyrGraph.title, dyrRecordsCount: dyr.records.length },
              cells: dyrGraph.cells,
            } as DiagramData;
          }
        }

        const parsed = parseRaw(text);
        const sldUri = deriveSldUri(params.uri);
        const sldText = await readSldSidecar(sldUri, params.sidecarContent);
        if (sldText) {
          const sldDrawing = parsePsseSld(sldText);
          applySldLayoutToCase(parsed as unknown as Parameters<typeof applySldLayoutToCase>[0], sldDrawing);
        }

        let pf: unknown;
        if (parsed.buses.size > 0 && parsed.buses.size <= 500) {
          try {
            pf = solvePowerFlow(parsed);
          } catch {
            // Render topology even when power flow fails to converge (e.g. islanded case)
            pf = undefined;
          }
        }
        const hasGeo = Boolean(parsed.substations?.some((s) => Boolean(s.lati || s.long)));
        const graph = buildPsseDiagram(
          parsed as Parameters<typeof buildPsseDiagram>[0],
          pf as Parameters<typeof buildPsseDiagram>[1],
          {
            ...params.psseOptions,
            layoutMode: params.psseOptions?.layoutMode ?? (hasGeo ? "geographic" : "auto"),
          },
        );

        // Legacy fallback for historical `.raw` files with inline `@! @edge` comments when absent from `.sld`
        const edgeVerticesMap = new Map<string, Array<{ x: number; y: number }>>();
        for (const rawLine of text.split(/\r?\n/)) {
          const m = /^@!\s*@edge\s+(\S+)\s+vertices=([^\s]+)/i.exec(rawLine.trim());
          if (m) {
            const pts = m[2]!
              .split(";")
              .map((pair) => {
                const [xs, ys] = pair.split(",");
                return { x: Number(xs), y: Number(ys) };
              })
              .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
            if (pts.length > 0) edgeVerticesMap.set(m[1]!, pts);
          }
        }
        if (edgeVerticesMap.size > 0) {
          for (const cell of graph.cells) {
            if (cell.shape === "edge" && !(Array.isArray(cell.vertices) && cell.vertices.length > 0)) {
              const srcCell = (cell as unknown as { source?: { cell?: string } }).source?.cell;
              const tgtCell = (cell as unknown as { target?: { cell?: string } }).target?.cell;
              const pts =
                edgeVerticesMap.get(cell.id) ??
                (srcCell && tgtCell
                  ? (edgeVerticesMap.get(`${srcCell}__${tgtCell}`) ?? edgeVerticesMap.get(`${tgtCell}__${srcCell}`))
                  : undefined);
              if (pts) {
                (cell as unknown as { vertices?: Array<{ x: number; y: number }> }).vertices = pts;
              }
            }
          }
        }
        return {
          nodes: graph.cells.filter((c) => c.shape !== "edge") as unknown as DiagramData["nodes"],
          edges: graph.cells.filter((c) => c.shape === "edge") as unknown as DiagramData["edges"],
          coordinateSystem: null,
          diagramBackground: null,
          metadata: {
            title: graph.title,
            title1: parsed.title1,
            title2: parsed.title2,
            busCount: parsed.buses.size,
            branchCount: parsed.branches.length,
            transformerCount: parsed.transformers.length,
            sidecarUri: sldUri,
          },
          cells: graph.cells,
        } as DiagramData;
      } catch {
        return null;
      }
    },

    async getComponentProperties(params: DiagramGetComponentPropertiesParams): Promise<ComponentPropertyData | null> {
      try {
        const text = await readPsseSource(params.uri);
        if (!text) return null;
        const cellId = params.componentName;

        if (params.uri.toLowerCase().endsWith(".dyr") || isLikelyDyrContent(text) || cellId.startsWith("dyr_")) {
          const dyr = parseDyr(text);
          if (cellId.startsWith("bus_")) {
            const busId = Number.parseInt(cellId.slice(4), 10);
            const hasBus = dyr.records.some((r) => r.ibus === busId);
            if (!hasBus) return null;
            const values = { i: busId, name: `BUS ${busId}` };
            return buildPropertyResponse(
              "PSS/E Dynamic Bus",
              `Bus ${busId}`,
              "PSS/E dynamic model host bus",
              [{ id: "identity", label: "Bus Identification", fields: [strField("name", "Bus Name", values.name)] }],
              values,
            );
          }
          if (cellId.startsWith("dyr_") || cellId.startsWith("gen_")) {
            const parts = cellId.split("_");
            const busId = Number.parseInt(parts[1] ?? "0", 10);
            const idPart = cellId.startsWith("dyr_") ? parts[2]?.trim() : parts.slice(3).join("_").trim();
            const modelPart = cellId.startsWith("dyr_") ? parts.slice(3).join("_").trim() : parts[2]?.trim();
            const rec = dyr.records.find(
              (r) =>
                r.ibus === busId &&
                (!idPart || (r.id.trim() || "1") === idPart) &&
                (!modelPart || r.model.trim() === modelPart),
            );
            if (!rec) return null;
            const schema = resolveDyrModelSchema(rec.model);
            const values: Record<string, unknown> = {};
            const fields: PropertyFieldConfig[] = [];
            if (schema?.icons) {
              for (let i = 0; i < schema.icons.length; i++) {
                const ic = schema.icons[i]!;
                const val = rec.namedIcons?.[ic.name] ?? rec.icons?.[i] ?? 0;
                values[ic.name] = val;
                fields.push(
                  typeof val === "string"
                    ? strField(ic.name, ic.description ? `${ic.name} — ${ic.description}` : ic.name, val)
                    : numField(ic.name, ic.description ? `${ic.name} — ${ic.description}` : ic.name, Number(val)),
                );
              }
            }
            if (schema) {
              for (let i = 0; i < schema.params.length; i++) {
                const p = schema.params[i]!;
                const val = rec.namedParams[p.name] ?? rec.con[i] ?? 0;
                values[p.name] = val;
                fields.push(numField(p.name, p.description ? `${p.name} — ${p.description}` : p.name, val, p.unit));
              }
            } else {
              for (let i = 0; i < rec.con.length; i++) {
                const key = `CON${i + 1}`;
                values[key] = rec.con[i]!;
                fields.push(numField(key, key, rec.con[i]!));
              }
            }
            return buildPropertyResponse(
              "PSS/E Dynamic Model",
              `${rec.model} (${rec.ibus}:${rec.id.trim() || "1"})`,
              schema?.title ?? `PSS/E ${rec.model} dynamic model`,
              [{ id: "dyr_params", label: `${rec.model} Parameters`, fields }],
              values,
            );
          }
          return null;
        }

        const psseCase = parseRaw(text);

        if (cellId.startsWith("bus_")) {
          const busId = Number.parseInt(cellId.slice(4), 10);
          const bus = psseCase.buses.get(busId);
          if (!bus) return null;
          const values = {
            i: bus.i,
            name: bus.name.trim(),
            baseKv: bus.baseKv,
            ide: bus.ide,
            vm: bus.vm,
            va: bus.va,
            area: bus.area,
            zone: bus.zone,
            owner: bus.owner,
            orientation: bus.orientation ?? 0,
          };
          return buildPropertyResponse(
            "PSS/E Bus",
            `Bus ${bus.i} (${bus.name.trim()})`,
            "PSS/E steady-state bus record",
            [
              {
                id: "identity",
                label: "Identification & Type",
                fields: [
                  strField("name", "Bus Name", values.name),
                  numField("baseKv", "Base kV", values.baseKv, "kV"),
                  {
                    key: "ide",
                    label: "Bus Type Code (IDE)",
                    kind: "choice",
                    defaultValue: values.ide,
                    choices: [
                      { label: "1 - PQ Load Bus", value: 1 },
                      { label: "2 - PV Generator Bus", value: 2 },
                      { label: "3 - Swing / Slack Bus", value: 3 },
                      { label: "4 - Isolated Bus", value: 4 },
                    ],
                  },
                ],
              },
              {
                id: "voltage",
                label: "Voltage & Topology",
                fields: [
                  numField("vm", "Voltage Magnitude", values.vm, "pu"),
                  numField("va", "Voltage Angle", values.va, "deg"),
                  {
                    key: "orientation",
                    label: "Busbar Orientation",
                    kind: "choice",
                    defaultValue: values.orientation,
                    choices: [
                      { label: "Horizontal (0°)", value: 0 },
                      { label: "Vertical (90°)", value: 90 },
                    ],
                  },
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("gen_")) {
          const [, busStr, ckt] = cellId.split("_");
          const busId = Number.parseInt(busStr ?? "0", 10);
          const gen = psseCase.generators.find((g) => g.i === busId && (!ckt || g.id.trim() === ckt));
          if (!gen) return null;
          const values = {
            i: gen.i,
            id: gen.id.trim(),
            pg: gen.pg,
            qg: gen.qg,
            vs: gen.vs,
            mbase: gen.mbase,
            qt: gen.qt,
            qb: gen.qb,
            pt: gen.pt,
            pb: gen.pb,
            stat: gen.stat,
          };
          return buildPropertyResponse(
            "PSS/E Generator",
            `Gen ${gen.i}:${gen.id.trim()}`,
            "PSS/E generator machine record",
            [
              {
                id: "dispatch",
                label: "Active / Reactive Dispatch",
                fields: [
                  numField("pg", "Pgen (PG)", values.pg, "MW"),
                  numField("qg", "Qgen (QG)", values.qg, "Mvar"),
                  numField("vs", "Scheduled Voltage (VS)", values.vs, "pu"),
                  numField("mbase", "MVA Base (MBASE)", values.mbase, "MVA"),
                  numField("stat", "In-Service Status (STAT)", values.stat),
                ],
              },
              {
                id: "limits",
                label: "Capability Limits",
                fields: [
                  numField("pt", "Pmax (PT)", values.pt, "MW"),
                  numField("pb", "Pmin (PB)", values.pb, "MW"),
                  numField("qt", "Qmax (QT)", values.qt, "Mvar"),
                  numField("qb", "Qmin (QB)", values.qb, "Mvar"),
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("load_")) {
          const [, busStr, ckt] = cellId.split("_");
          const busId = Number.parseInt(busStr ?? "0", 10);
          const load = psseCase.loads.find((l) => l.i === busId && (!ckt || l.id.trim() === ckt));
          if (!load) return null;
          const values = {
            i: load.i,
            id: load.id.trim(),
            pl: load.pl,
            ql: load.ql,
            ip: load.ip,
            iq: load.iq,
            yp: load.yp,
            yq: load.yq,
            status: load.status,
          };
          return buildPropertyResponse(
            "PSS/E Load",
            `Load ${load.i}:${load.id.trim()}`,
            "PSS/E ZIP load record",
            [
              {
                id: "power",
                label: "Constant Power / Current / Admittance",
                fields: [
                  numField("pl", "Active Power (PL)", values.pl, "MW"),
                  numField("ql", "Reactive Power (QL)", values.ql, "Mvar"),
                  numField("ip", "Constant Current P (IP)", values.ip, "MW"),
                  numField("iq", "Constant Current Q (IQ)", values.iq, "Mvar"),
                  numField("yp", "Constant Admittance G (YP)", values.yp, "MW"),
                  numField("yq", "Constant Admittance B (YQ)", values.yq, "Mvar"),
                  numField("status", "In-Service Status", values.status),
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("shunt_")) {
          const [, busStr, ckt] = cellId.split("_");
          const busId = Number.parseInt(busStr ?? "0", 10);
          const shunt = psseCase.fixedShunts.find((s) => s.i === busId && (!ckt || s.id.trim() === ckt));
          if (!shunt) return null;
          const values = { i: shunt.i, id: shunt.id.trim(), gl: shunt.gl, bl: shunt.bl, status: shunt.status };
          return buildPropertyResponse(
            "PSS/E Fixed Shunt",
            `Shunt ${shunt.i}:${shunt.id.trim()}`,
            "PSS/E fixed shunt record",
            [
              {
                id: "shunt",
                label: "Shunt Admittance",
                fields: [
                  numField("gl", "Conductance (GL)", values.gl, "MW"),
                  numField("bl", "Susceptance (BL)", values.bl, "Mvar"),
                  numField("status", "In-Service Status", values.status),
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("swshunt_")) {
          const [, busStr] = cellId.split("_");
          const busId = Number.parseInt(busStr ?? "0", 10);
          const sw = psseCase.switchedShunts.find((s) => s.i === busId);
          if (!sw) return null;
          const values = {
            i: sw.i,
            binit: sw.binit,
            vswhi: sw.vswhi,
            vswlo: sw.vswlo,
            stat: sw.stat,
          };
          return buildPropertyResponse(
            "PSS/E Switched Shunt",
            `Switched Shunt ${sw.i}`,
            "PSS/E switched shunt record",
            [
              {
                id: "control",
                label: "Voltage Control & Initial Susceptance",
                fields: [
                  numField("binit", "Initial Susceptance (BINIT)", values.binit, "Mvar"),
                  numField("vswhi", "Upper Voltage Band (VSWHI)", values.vswhi, "pu"),
                  numField("vswlo", "Lower Voltage Band (VSWLO)", values.vswlo, "pu"),
                  numField("stat", "In-Service Status (STAT)", values.stat),
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("line_") || cellId.startsWith("branch_")) {
          const [, iStr, jStr, ckt] = cellId.split("_");
          const iBus = Math.abs(Number.parseInt(iStr ?? "0", 10));
          const jBus = Math.abs(Number.parseInt(jStr ?? "0", 10));
          const br = psseCase.branches.find(
            (b) => b.i === iBus && Math.abs(b.j) === jBus && (!ckt || b.ckt.trim() === ckt),
          );
          if (!br) return null;
          const values = {
            i: br.i,
            j: br.j,
            ckt: br.ckt.trim(),
            r: br.r,
            x: br.x,
            b: br.b,
            rateA: br.rateA,
            rateB: br.rateB,
            rateC: br.rateC,
            st: br.st,
          };
          return buildPropertyResponse(
            "PSS/E AC Branch",
            `Branch ${br.i}-${Math.abs(br.j)} (${br.ckt.trim()})`,
            "PSS/E non-transformer transmission branch record",
            [
              {
                id: "impedance",
                label: "Impedance & Ratings",
                fields: [
                  numField("r", "Series Resistance (R)", values.r, "pu"),
                  numField("x", "Series Reactance (X)", values.x, "pu"),
                  numField("b", "Total Line Charging (B)", values.b, "pu"),
                  numField("rateA", "Rate A (Normal)", values.rateA, "MVA"),
                  numField("rateB", "Rate B (Emergency)", values.rateB, "MVA"),
                  numField("st", "Branch Status (ST)", values.st),
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("xfmr_")) {
          const isW3Leg = cellId.endsWith("_w3");
          const normId = isW3Leg ? cellId.slice(0, -3) : cellId;
          const [, iStr, jStr, ckt] = normId.split("_");
          const iBus = Number.parseInt(iStr ?? "0", 10);
          const jBus = Number.parseInt(jStr ?? "0", 10);
          const xf = psseCase.transformers.find(
            (t) =>
              (isW3Leg ? t.i === iBus && t.k === jBus : t.i === iBus && t.j === jBus) && (!ckt || t.ckt.trim() === ckt),
          );
          if (!xf) return null;
          const values = {
            i: xf.i,
            j: xf.j,
            k: xf.k,
            ckt: xf.ckt.trim(),
            name: xf.name.trim(),
            r12: xf.r12,
            x12: xf.x12,
            sbase12: xf.sbase12,
            r23: xf.r23 ?? 0,
            x23: xf.x23 ?? 0,
            r31: xf.r31 ?? 0,
            x31: xf.x31 ?? 0,
            windv1: xf.windv1,
            nomv1: xf.nomv1,
            windv2: xf.windv2,
            nomv2: xf.nomv2,
            windv3: xf.windv3 ?? 1.0,
            ang1: xf.ang1,
            rata1: xf.rata1,
            stat: xf.stat,
          };
          const fields: PropertyFieldConfig[] = [
            strField("name", "Transformer Name", values.name),
            numField("r12", "R1-2 Resistance", values.r12, "pu"),
            numField("x12", "X1-2 Reactance", values.x12, "pu"),
            numField("windv1", "Winding 1 Off-Nominal Tap (WINDV1)", values.windv1, "pu"),
            numField("windv2", "Winding 2 Off-Nominal Tap (WINDV2)", values.windv2, "pu"),
            ...(xf.k !== 0
              ? [
                  numField("r23", "R2-3 Resistance", values.r23, "pu"),
                  numField("x23", "X2-3 Reactance", values.x23, "pu"),
                  numField("r31", "R3-1 Resistance", values.r31, "pu"),
                  numField("x31", "X3-1 Reactance", values.x31, "pu"),
                  numField("windv3", "Winding 3 Off-Nominal Tap (WINDV3)", values.windv3, "pu"),
                ]
              : []),
            numField("ang1", "Phase Shift Angle (ANG1)", values.ang1, "deg"),
            numField("rata1", "Winding 1 Rate A (RATA1)", values.rata1, "MVA"),
            numField("stat", "Transformer Status (STAT)", values.stat),
          ];
          return buildPropertyResponse(
            xf.k !== 0 ? "PSS/E 3-Winding Transformer" : "PSS/E 2-Winding Transformer",
            `XFMR ${xf.i}-${xf.j}${xf.k !== 0 ? `-${xf.k}` : ""} (${xf.ckt.trim()})`,
            "PSS/E transformer record",
            [{ id: "winding", label: "Winding Impedance & Tap Settings", fields }],
            values,
          );
        }

        if (cellId.startsWith("hvdc_")) {
          const rest = cellId.replace(/^hvdc_(?:rec_|inv_)?/, "");
          const parts = rest.split("_");
          const iBus = Number.parseInt(parts[0] ?? "0", 10);
          const jBus = Number.parseInt(parts[1] ?? "0", 10);
          const dcName = parts.slice(2).join("_");
          const dc = psseCase.twoTerminalDc.find(
            (d) =>
              (dcName && (d.name === dcName || String(d.i ?? "") === dcName)) || (d.ipr === iBus && d.ipi === jBus),
          );
          if (!dc) return null;
          const values = {
            name: dc.name ?? String(dc.i ?? dcName),
            ipr: dc.ipr ?? iBus,
            ipi: dc.ipi ?? jBus,
            mdc: dc.mdc,
            rdc: dc.rdc,
            setvl: dc.setvl,
            vschd: dc.vschd,
          };
          return buildPropertyResponse(
            "PSS/E Two-Terminal DC Line",
            `HVDC ${values.name} (${values.ipr}-${values.ipi})`,
            "PSS/E LCC two-terminal HVDC transmission link",
            [
              {
                id: "dc",
                label: "HVDC Control & Schedule",
                fields: [
                  numField("mdc", "Control Mode (MDC)", values.mdc),
                  numField("rdc", "DC Line Resistance (RDC)", values.rdc, "Ohm"),
                  numField("setvl", "Scheduled DC Power/Current (SETVL)", values.setvl, "MW"),
                  numField("vschd", "Scheduled DC Voltage (VSCHD)", values.vschd, "kV"),
                ],
              },
            ],
            values,
          );
        }

        if (cellId.startsWith("vscdc_")) {
          const rest = cellId.replace(/^vscdc_(?:rec_|inv_)?/, "");
          const parts = rest.split("_");
          const iBus = Number.parseInt(parts[0] ?? "0", 10);
          const jBus = Number.parseInt(parts[1] ?? "0", 10);
          const dcName = parts.slice(2).join("_");
          const vsc = psseCase.vscDc.find(
            (d) => (dcName && d.name === dcName) || (d.ibus1 === iBus && d.ibus2 === jBus),
          );
          if (!vsc) return null;
          const values = {
            name: vsc.name,
            ibus1: vsc.ibus1 ?? iBus,
            ibus2: vsc.ibus2 ?? jBus,
            mdc: vsc.mdc,
            rdc: vsc.rdc,
          };
          return buildPropertyResponse(
            "PSS/E VSC-HVDC Link",
            `VSC-HVDC ${values.name} (${values.ibus1}-${values.ibus2})`,
            "PSS/E voltage-source converter HVDC link",
            [
              {
                id: "vsc",
                label: "VSC-HVDC Link Parameters",
                fields: [
                  numField("mdc", "Control Mode (MDC)", values.mdc),
                  numField("rdc", "DC Line Resistance (RDC)", values.rdc, "Ohm"),
                ],
              },
            ],
            values,
          );
        }

        return null;
      } catch {
        return null;
      }
    },

    async applyEdits(params: DiagramApplyEditsParams): Promise<DiagramApplyEditsResult> {
      const initialText = await readPsseSource(params.uri);
      if (initialText === null) {
        return { seq: params.seq, edits: [], renderHint: "none" };
      }

      const lowerUri = params.uri.toLowerCase();
      const isDirectSldUri = lowerUri.endsWith(".sld") || lowerUri.endsWith(".drw");
      const sldUri = deriveSldUri(params.uri);
      type SldEdit = PsseSldLayoutEdit;

      const defaultNodeSize = (cellId: string): { w: number; h: number } => {
        if (cellId.startsWith("gen_")) return { w: 118, h: 42 };
        if (cellId.startsWith("load_")) return { w: 114, h: 38 };
        if (cellId.startsWith("shunt_") || cellId.startsWith("swshunt_")) return { w: 102, h: 36 };
        if (
          cellId.startsWith("hvdc_rec_") ||
          cellId.startsWith("hvdc_inv_") ||
          cellId.startsWith("vscdc_rec_") ||
          cellId.startsWith("vscdc_inv_")
        ) {
          return { w: 96, h: 44 };
        }
        return { w: 210, h: 46 };
      };

      const cellToSldSpatialEdit = (
        cellId: string,
        opts: { x?: number; y?: number; width?: number; height?: number; orientation?: number },
      ): SldEdit | null => {
        if (cellId.startsWith("bus_")) {
          const busNumber = Number.parseInt(cellId.slice(4), 10);
          if (!Number.isFinite(busNumber)) return null;
          return { kind: "bus", busNumber, ...opts };
        }
        if (cellId.startsWith("gen_")) {
          const parts = cellId.split("_");
          const busNumber = Number.parseInt(parts[1] ?? "0", 10);
          const id = parts.slice(2).join("_") || "1";
          if (!Number.isFinite(busNumber)) return null;
          return { kind: "component", componentKind: "generator", busNumber, id, ...opts };
        }
        if (cellId.startsWith("load_")) {
          const parts = cellId.split("_");
          const busNumber = Number.parseInt(parts[1] ?? "0", 10);
          const id = parts.slice(2).join("_") || "1";
          if (!Number.isFinite(busNumber)) return null;
          return { kind: "component", componentKind: "load", busNumber, id, ...opts };
        }
        if (cellId.startsWith("shunt_")) {
          const parts = cellId.split("_");
          const busNumber = Number.parseInt(parts[1] ?? "0", 10);
          const id = parts.slice(2).join("_") || "1";
          if (!Number.isFinite(busNumber)) return null;
          return { kind: "component", componentKind: "shunt", busNumber, id, ...opts };
        }
        if (cellId.startsWith("swshunt_")) {
          const parts = cellId.split("_");
          const busNumber = Number.parseInt(parts[1] ?? "0", 10);
          const id = parts.slice(2).join("_") || "SW";
          if (!Number.isFinite(busNumber)) return null;
          return { kind: "component", componentKind: "switched_shunt", busNumber, id, ...opts };
        }
        if (
          cellId.startsWith("hvdc_rec_") ||
          cellId.startsWith("hvdc_inv_") ||
          cellId.startsWith("vscdc_rec_") ||
          cellId.startsWith("vscdc_inv_")
        ) {
          const isVsc = cellId.startsWith("vscdc_");
          const role = cellId.includes("_rec_") ? "rec" : "inv";
          const rest = cellId.replace(/^(?:hvdc|vscdc)_(?:rec|inv)_/, "");
          const parts = rest.split("_");
          const busNumber = Number.parseInt(parts[0] ?? "0", 10);
          const toBus = Number.parseInt(parts[1] ?? "0", 10) || undefined;
          const id = parts.slice(2).join("_") || "1";
          return {
            kind: "component",
            componentKind: isVsc ? "vscdc" : "hvdc",
            busNumber: role === "rec" ? busNumber : (toBus ?? busNumber),
            toBus: role === "rec" ? toBus : busNumber,
            role,
            id,
            ...opts,
          };
        }
        return null;
      };

      const edgeKeyToSldEdit = (
        key: string,
        vertices: Array<{ x: number; y: number }>,
        fallbackSrc?: string,
        fallbackTgt?: string,
      ): SldEdit | null => {
        const cleanVerts = vertices
          .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
          .map((p) => ({
            x: Math.round(p.x),
            y: Math.round(p.y),
          }));
        if (key.startsWith("branch_") || key.startsWith("line_")) {
          const parts = key.split("_");
          const fromBus = Number.parseInt(parts[1] ?? "0", 10);
          const toBus = Number.parseInt(parts[2] ?? "0", 10);
          const ckt = parts[3] ?? "1";
          if (fromBus > 0 && toBus > 0)
            return { kind: "edge", edgeKind: "branch", fromBus, toBus, ckt, vertices: cleanVerts };
        } else if (key.startsWith("xfmr_")) {
          const isW3 = key.endsWith("_w3");
          const norm = isW3 ? key.slice(0, -3) : key;
          const parts = norm.split("_");
          const fromBus = Number.parseInt(parts[1] ?? "0", 10);
          const toBus = Number.parseInt(parts[2] ?? "0", 10);
          const ckt = parts[3] ?? "1";
          if (fromBus > 0 && toBus > 0) {
            return {
              kind: "edge",
              edgeKind: isW3 ? "transformer_w3" : "transformer",
              fromBus,
              toBus,
              ckt,
              vertices: cleanVerts,
            };
          }
        } else if (key.startsWith("hvdc_") || key.startsWith("vscdc_")) {
          const isVsc = key.startsWith("vscdc_");
          const rest = key.replace(/^(?:hvdc|vscdc)_/, "");
          const parts = rest.split("_");
          const fromBus = Number.parseInt(parts[0] ?? "0", 10);
          const toBus = Number.parseInt(parts[1] ?? "0", 10);
          const ckt = parts.slice(2).join("_") || "1";
          if (fromBus > 0 && toBus > 0) {
            return { kind: "edge", edgeKind: isVsc ? "vscdc" : "hvdc", fromBus, toBus, ckt, vertices: cleanVerts };
          }
        }
        const busA = fallbackSrc?.startsWith("bus_") ? Number.parseInt(fallbackSrc.slice(4), 10) : NaN;
        const busB = fallbackTgt?.startsWith("bus_") ? Number.parseInt(fallbackTgt.slice(4), 10) : NaN;
        if (Number.isFinite(busA) && Number.isFinite(busB)) {
          return { kind: "edge", edgeKind: "branch", fromBus: busA, toBus: busB, ckt: "1", vertices: cleanVerts };
        }
        return null;
      };

      const cellToSldDeleteEdit = (cellId: string): SldEdit | null => {
        if (cellId.startsWith("bus_")) {
          const busNumber = Number.parseInt(cellId.slice(4), 10);
          return Number.isFinite(busNumber) ? { kind: "deleteBus", busNumber } : null;
        }
        if (cellId.startsWith("gen_")) {
          const parts = cellId.split("_");
          return {
            kind: "deleteComponent",
            componentKind: "generator",
            busNumber: Number.parseInt(parts[1] ?? "0", 10),
            id: parts.slice(2).join("_") || "1",
          };
        }
        if (cellId.startsWith("load_")) {
          const parts = cellId.split("_");
          return {
            kind: "deleteComponent",
            componentKind: "load",
            busNumber: Number.parseInt(parts[1] ?? "0", 10),
            id: parts.slice(2).join("_") || "1",
          };
        }
        if (cellId.startsWith("shunt_")) {
          const parts = cellId.split("_");
          return {
            kind: "deleteComponent",
            componentKind: "shunt",
            busNumber: Number.parseInt(parts[1] ?? "0", 10),
            id: parts.slice(2).join("_") || "1",
          };
        }
        if (cellId.startsWith("swshunt_")) {
          const parts = cellId.split("_");
          return {
            kind: "deleteComponent",
            componentKind: "switched_shunt",
            busNumber: Number.parseInt(parts[1] ?? "0", 10),
            id: parts.slice(2).join("_") || "SW",
          };
        }
        if (cellId.startsWith("branch_") || cellId.startsWith("line_")) {
          const parts = cellId.split("_");
          return {
            kind: "deleteEdge",
            edgeKind: "branch",
            fromBus: Math.abs(Number.parseInt(parts[1] ?? "0", 10)),
            toBus: Math.abs(Number.parseInt(parts[2] ?? "0", 10)),
            ckt: parts[3] ?? "1",
          };
        }
        if (cellId.startsWith("xfmr_")) {
          const isW3 = cellId.endsWith("_w3");
          const norm = isW3 ? cellId.slice(0, -3) : cellId;
          const parts = norm.split("_");
          return {
            kind: "deleteEdge",
            edgeKind: isW3 ? "transformer_w3" : "transformer",
            fromBus: Math.abs(Number.parseInt(parts[1] ?? "0", 10)),
            toBus: Math.abs(Number.parseInt(parts[2] ?? "0", 10)),
            ckt: parts[3] ?? "1",
          };
        }
        return null;
      };

      const sldEdits: SldEdit[] = [];
      const pendingAddedPositions: Array<{ className: string; x: number; y: number; beforeRaw?: string }> = [];
      const rawActions: DiagramApplyEditsParams["actions"][number][] = [];

      for (const act of params.actions) {
        if (act.type === "move") {
          for (const item of act.items) {
            if (item.connectedOnly) continue;
            const id = item.id || item.name;
            const sz = defaultNodeSize(id);
            const cx = Math.round(item.x + (item.width ?? sz.w) / 2);
            const cy = Math.round(item.y + (item.height ?? sz.h) / 2);
            const sldEdit = cellToSldSpatialEdit(id, { x: cx, y: cy });
            if (sldEdit) sldEdits.push(sldEdit);
          }
        } else if (act.type === "resize") {
          const item = (
            act as { item?: { id?: string; name: string; x: number; y: number; width?: number; height?: number } }
          ).item;
          if (item) {
            const id = item.id || item.name;
            const sz = defaultNodeSize(id);
            const cx = Math.round(item.x + (item.width ?? sz.w) / 2);
            const cy = Math.round(item.y + (item.height ?? sz.h) / 2);
            const sldEdit = cellToSldSpatialEdit(id, {
              x: cx,
              y: cy,
              ...(item.width !== undefined ? { width: Math.round(item.width) } : {}),
              ...(item.height !== undefined ? { height: Math.round(item.height) } : {}),
            });
            if (sldEdit) sldEdits.push(sldEdit);
          }
        } else if (act.type === "rotate") {
          const item = (act as { item?: { id?: string; name: string; rotation?: number } }).item;
          if (item) {
            const id = item.id || item.name;
            const deg = ((Math.round(item.rotation ?? 0) % 360) + 360) % 360;
            const orient = deg === 90 || deg === 270 ? 90 : 0;
            const sldEdit = cellToSldSpatialEdit(id, { orientation: orient });
            if (sldEdit) sldEdits.push(sldEdit);
          }
        } else if (act.type === "moveEdge") {
          for (const edge of act.edges) {
            const srcBus = edge.source.split(".")[0] ?? edge.source;
            const tgtBus = edge.target.split(".")[0] ?? edge.target;
            const pts = edge.points.length > 2 ? edge.points.slice(1, -1) : edge.points;
            const sldEdit = edgeKeyToSldEdit(edge.id || `${srcBus}__${tgtBus}`, pts, srcBus, tgtBus);
            if (sldEdit) sldEdits.push(sldEdit);
          }
        } else if (act.type === "updateProperty" && act.key === "vertices" && Array.isArray(act.value)) {
          const sldEdit = edgeKeyToSldEdit(act.name, act.value as Array<{ x: number; y: number }>);
          if (sldEdit) sldEdits.push(sldEdit);
        } else if (act.type === "updateProperty" && act.key === "orientation") {
          const orient = Math.round(Number(act.value)) === 90 ? 90 : 0;
          const sldEdit = cellToSldSpatialEdit(act.name, { orientation: orient });
          if (sldEdit) sldEdits.push(sldEdit);
        } else if (act.type === "deleteComponents") {
          for (const name of act.names) {
            const del = cellToSldDeleteEdit(name);
            if (del) sldEdits.push(del);
          }
          rawActions.push(act);
        } else if (act.type === "addComponent") {
          const hasPos =
            typeof act.x === "number" && Number.isFinite(act.x) && typeof act.y === "number" && Number.isFinite(act.y);
          if (hasPos) {
            pendingAddedPositions.push({ className: act.className, x: Math.round(act.x), y: Math.round(act.y) });
          }
          // Keep `.raw` clean of inline `@pos` on `.raw` writes; `.sld` captures coordinates below
          rawActions.push({
            ...act,
            x: undefined,
            y: undefined,
          } as unknown as DiagramApplyEditsParams["actions"][number]);
        } else {
          rawActions.push(act);
        }
      }

      // Direct `.sld` / `.drw` document edit
      if (isDirectSldUri) {
        const nextSld = sldEdits.length > 0 ? upsertSldLayoutEdit(initialText, sldEdits) : initialText;
        sldCache.set(params.uri, nextSld);
        const edits = await computeMinimalPsseTextEdits(initialText, nextSld);
        return {
          seq: params.seq,
          edits,
          renderHint: edits.length > 0 ? "none" : "none",
        };
      }

      // Helper to apply non-spatial actions to `.raw`/`.dyr`
      let rawEdits: TextEdit[] = [];
      let workingText = initialText;

      if (rawActions.length > 0) {
        const applyOffsetTextEdits = (src: string, textEdits: TextEdit[]): string => {
          const lines = src.split("\n");
          const lineStartOffsets: number[] = [0];
          for (let i = 0; i < lines.length; i++) {
            lineStartOffsets.push(lineStartOffsets[i]! + lines[i]!.length + 1);
          }
          const toOffset = (pos: { line: number; character: number }) =>
            (lineStartOffsets[Math.min(pos.line, lines.length - 1)] ?? src.length) + pos.character;
          const sorted = [...textEdits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start));
          let out = src;
          for (const e of sorted) {
            out = out.slice(0, toOffset(e.range.start)) + e.newText + out.slice(toOffset(e.range.end));
          }
          return out;
        };

        const isFastRawCstOnly = rawActions.every((a) => {
          const t = (a as { type: string }).type;
          return t === "toggleDisable" || t === "updateParameter" || t === "updateProperty" || t === "updateName";
        });
        const isStructuralRawCstOnly = rawActions.every((a) => {
          const t = (a as { type: string }).type;
          return (
            t === "deleteComponents" ||
            t === "connect" ||
            t === "disconnect" ||
            t === "reconnect" ||
            t === "addComponent"
          );
        });

        let handledFast = false;
        if (isFastRawCstOnly) {
          const fastChanges = new Map<string, Record<string, unknown>>();
          for (const act of rawActions) {
            if (act.type === "updateProperty") {
              const bag = fastChanges.get(act.name) ?? {};
              bag[act.key] = act.value;
              fastChanges.set(act.name, bag);
            } else if (act.type === "updateParameter") {
              const bag = fastChanges.get(act.name) ?? {};
              bag[act.parameter] = act.value;
              fastChanges.set(act.name, bag);
            } else if (act.type === "updateName") {
              const bag = fastChanges.get(act.oldName) ?? {};
              bag["name"] = act.newName;
              fastChanges.set(act.oldName, bag);
            } else if ((act as { type: string }).type === "toggleDisable") {
              const td = act as unknown as { name: string; disabled?: boolean };
              const bag = fastChanges.get(td.name) ?? {};
              const inService = td.disabled ? 0 : 1;
              if (td.name.startsWith("bus_")) {
                bag["ide"] = td.disabled ? 4 : 1;
              } else {
                bag["stat"] = inService;
                bag["status"] = inService;
                bag["st"] = inService;
              }
              fastChanges.set(td.name, bag);
            }
          }
          const session = sessionCache.getOrUpdate(params.uri, initialText, () =>
            createPsseCstSession(initialText, params.uri),
          );
          try {
            const cstEdits = planPsseOptimisticEditsOnSession(session, fastChanges, []);
            if (cstEdits !== null) {
              rawEdits = cstEdits;
              workingText = applyOffsetTextEdits(initialText, cstEdits);
              handledFast = true;
            }
          } catch {
            // Fall through to general path
          }
        } else if (isStructuralRawCstOnly && !rawActions.some((a) => a.type === "addComponent")) {
          const session = sessionCache.getOrUpdate(params.uri, initialText, () =>
            createPsseCstSession(initialText, params.uri),
          );
          try {
            const cstEdits = planPsseStructuralEditsOnSession(
              session,
              rawActions as Parameters<typeof planPsseStructuralEditsOnSession>[1],
            );
            if (cstEdits !== null) {
              rawEdits = cstEdits;
              workingText = applyOffsetTextEdits(initialText, cstEdits);
              handledFast = true;
            }
          } catch {
            // Fall through to general path
          }
        }

        if (!handledFast) {
          const batchedChanges = new Map<string, Record<string, unknown>>();
          const flushBatchedChanges = () => {
            for (const [cellId, changes] of batchedChanges) {
              workingText = applyPsseDiagramWriteback(workingText, cellId, changes);
            }
            batchedChanges.clear();
          };

          for (const act of rawActions) {
            if (act.type === "updateProperty") {
              const bag = batchedChanges.get(act.name) ?? {};
              bag[act.key] = act.value;
              batchedChanges.set(act.name, bag);
            } else if (act.type === "updateParameter") {
              const bag = batchedChanges.get(act.name) ?? {};
              bag[act.parameter] = act.value;
              batchedChanges.set(act.name, bag);
            } else if (act.type === "updateName") {
              const bag = batchedChanges.get(act.oldName) ?? {};
              bag["name"] = act.newName;
              batchedChanges.set(act.oldName, bag);
            } else if (act.type === "addComponent") {
              flushBatchedChanges();
              const unifiedIndex = getUnifiedIndexFromDeps(backends);
              const foreignRes = unifiedIndex
                ? resolveCrossLanguageComponentDrop(unifiedIndex, act.className, "modelica", workingText)
                : null;
              if (foreignRes && (foreignRes.sourceLanguage === "modelica" || foreignRes.sourceLanguage === "pscad")) {
                const posMeta = pendingAddedPositions.shift();
                const sep = workingText.endsWith("\n") || workingText.length === 0 ? "" : "\n";
                workingText = `${workingText}${sep}@! @polyglot ${foreignRes.className} x=${posMeta?.x ?? 0} y=${posMeta?.y ?? 0}\n`;
              } else {
                const posMeta = pendingAddedPositions.shift();
                const beforeText = workingText;
                const paramsMap = (act as { parameters?: Record<string, unknown> }).parameters;
                workingText = addPsseDiagramComponent(workingText, act.className, posMeta?.x, posMeta?.y, paramsMap, {
                  omitPosComment: true,
                });
                if (posMeta) {
                  try {
                    const beforeCase = parseRaw(beforeText);
                    const afterCase = parseRaw(workingText);
                    for (const busNum of afterCase.buses.keys()) {
                      if (!beforeCase.buses.has(busNum)) {
                        sldEdits.push({ kind: "bus", busNumber: busNum, x: posMeta.x, y: posMeta.y });
                      }
                    }
                    const beforeGens = new Set(beforeCase.generators.map((g) => `${g.i}:${g.id.trim()}`));
                    for (const g of afterCase.generators) {
                      if (!beforeGens.has(`${g.i}:${g.id.trim()}`)) {
                        sldEdits.push({
                          kind: "component",
                          componentKind: "generator",
                          busNumber: g.i,
                          id: g.id.trim() || "1",
                          x: posMeta.x,
                          y: posMeta.y,
                        });
                      }
                    }
                    const beforeLoads = new Set(beforeCase.loads.map((l) => `${l.i}:${l.id.trim()}`));
                    for (const l of afterCase.loads) {
                      if (!beforeLoads.has(`${l.i}:${l.id.trim()}`)) {
                        sldEdits.push({
                          kind: "component",
                          componentKind: "load",
                          busNumber: l.i,
                          id: l.id.trim() || "1",
                          x: posMeta.x,
                          y: posMeta.y,
                        });
                      }
                    }
                    const beforeShunts = new Set(beforeCase.fixedShunts.map((s) => `${s.i}:${s.id.trim()}`));
                    for (const s of afterCase.fixedShunts) {
                      if (!beforeShunts.has(`${s.i}:${s.id.trim()}`)) {
                        sldEdits.push({
                          kind: "component",
                          componentKind: "shunt",
                          busNumber: s.i,
                          id: s.id.trim() || "1",
                          x: posMeta.x,
                          y: posMeta.y,
                        });
                      }
                    }
                    const beforeSw = new Set(beforeCase.switchedShunts.map((s) => s.i));
                    for (const s of afterCase.switchedShunts) {
                      if (!beforeSw.has(s.i)) {
                        sldEdits.push({
                          kind: "component",
                          componentKind: "switched_shunt",
                          busNumber: s.i,
                          id: "SW",
                          x: posMeta.x,
                          y: posMeta.y,
                        });
                      }
                    }
                  } catch {
                    // ignore non-raw post-add diff
                  }
                }
              }
            } else if (act.type === "deleteComponents") {
              flushBatchedChanges();
              workingText = deletePsseDiagramComponents(workingText, act.names);
            } else if (act.type === "connect") {
              flushBatchedChanges();
              workingText = connectPsseDiagramBuses(workingText, act.source, act.target);
            } else if (act.type === "disconnect") {
              flushBatchedChanges();
              workingText = disconnectPsseDiagramBuses(workingText, act.source, act.target, act.id);
            } else if (act.type === "reconnect") {
              flushBatchedChanges();
              const session = sessionCache.getOrUpdate(params.uri, workingText, () =>
                createPsseCstSession(workingText, params.uri),
              );
              const cstEdits = planPsseStructuralEditsOnSession(session, [
                act as Parameters<typeof planPsseStructuralEditsOnSession>[1][number],
              ]);
              if (cstEdits && cstEdits.length > 0) {
                workingText = applyOffsetTextEdits(workingText, cstEdits);
              }
            } else if ((act as { type: string }).type === "toggleDisable") {
              const td = act as unknown as { name: string; disabled?: boolean };
              const bag = batchedChanges.get(td.name) ?? {};
              const inService = td.disabled ? 0 : 1;
              if (td.name.startsWith("bus_")) {
                bag["ide"] = td.disabled ? 4 : 1;
              } else {
                bag["stat"] = inService;
                bag["status"] = inService;
                bag["st"] = inService;
              }
              batchedChanges.set(td.name, bag);
            }
          }

          flushBatchedChanges();
          rawEdits = await computeMinimalPsseTextEdits(initialText, workingText);
        }
      }

      let sidecarResult: { sidecarUri?: string; sidecarContent?: string } = {};
      if (sldEdits.length > 0) {
        const paramSidecar = (params as { sidecarContent?: string }).sidecarContent;
        const currentSld = (await readSldSidecar(sldUri, paramSidecar)) ?? "";
        const updatedSld = upsertSldLayoutEdit(currentSld, sldEdits, { title: "PSS/E Single-Line Diagram" });
        sldCache.set(sldUri, updatedSld);
        await writeSldToDiskIfExists(sldUri, updatedSld);
        sidecarResult = { sidecarUri: sldUri, sidecarContent: updatedSld };
      }

      const hasStructuralOrRename = rawActions.some(
        (a) =>
          a.type === "addComponent" ||
          a.type === "deleteComponents" ||
          a.type === "connect" ||
          a.type === "disconnect" ||
          a.type === "reconnect" ||
          a.type === "updateName",
      );

      return {
        seq: params.seq,
        edits: rawEdits,
        renderHint: rawEdits.length > 0 && hasStructuralOrRename ? "immediate" : "none",
        ...sidecarResult,
      };
    },

    getPalette(): DiagramPalette {
      const categories: DiagramPalette["categories"] = [
        {
          name: "Substation Buses",
          items: [
            { label: "PQ Load Bus", className: "psse:bus_pq", description: "IDE=1 PQ load substation bus" },
            { label: "PV Generator Bus", className: "psse:bus_pv", description: "IDE=2 PV voltage-controlled bus" },
            { label: "Swing / Slack Bus", className: "psse:bus_slack", description: "IDE=3 reference swing bus" },
          ],
        },
        {
          name: "Generation & Shunts",
          items: [
            { label: "Synchronous Generator", className: "psse:generator", description: "Generator dispatch unit" },
            { label: "ZIP Load", className: "psse:load", description: "Constant MVA / current / admittance load" },
            { label: "Fixed Shunt", className: "psse:fixed_shunt", description: "Static capacitor / reactor shunt" },
            {
              label: "Switched Shunt",
              className: "psse:switched_shunt",
              description: "Voltage-regulated shunt bank",
            },
          ],
        },
        {
          name: "Transmission & Transformation",
          items: [
            { label: "AC Branch", className: "psse:branch", description: "Non-transformer AC transmission line" },
            {
              label: "2-Winding Transformer",
              className: "psse:xfmr_2w",
              description: "Two-winding LTC/phase transformer",
            },
            {
              label: "3-Winding Transformer",
              className: "psse:xfmr_3w",
              description: "Three-winding power transformer",
            },
          ],
        },
      ];

      // Append cleanroom @modelscript/psse-std-lib dynamic blocks with embedded SVG icons
      const pkgs = globalLibraryRegistry.getPackagesForLanguage("psse");
      const byCat = new Map<string, DiagramPalette["categories"][number]["items"]>();
      for (const pkg of pkgs) {
        for (const d of pkg.diagrams) {
          const catTitle = `Dynamic: ${(d.category ?? "model").toUpperCase()}`;
          let list = byCat.get(catTitle);
          if (!list) {
            list = [];
            byCat.set(catTitle, list);
          }
          list.push({
            label: d.aliases?.[0] ?? d.namePath.replace(/^psse:/, ""),
            className: d.namePath,
            description: d.label ?? d.namePath,
            iconSvg: d.svg,
          });
        }
      }
      for (const [name, items] of byCat) {
        categories.push({ name, items });
      }

      return { categories };
    },
  };
}
