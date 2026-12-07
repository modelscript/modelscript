// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Digital & Quantitative Humanities Subcommand (`msx humanities`).
 *
 * Actions:
 * - `chronology` : EDTF interval & Allen/lifespan verification via `ChronologyTheoryOracle`
 * - `harris`     : Archaeological Harris Matrix DAG verification & optional SVG rendering
 * - `stemma`     : Textual criticism stemma acyclicity, contamination check & optional SVG rendering
 * - `standoff`   : Linear-memory standoff annotation span overlap/containment queries
 * - `quant`      : Quantitative humanities DAE model builder (`cliodynamics` | `epidemic` | `linguistic`)
 */

import {
  renderHarrisMatrixDiagramSvg,
  renderStemmaDiagramSvg,
  type HarrisContextNode,
  type HarrisMatrixDiagramInput,
  type HarrisRelationType,
  type HarrisStratigraphicEdge,
  type HarrisUnitType,
  type HumanitiesTheme,
  type StemmaDiagramInput,
  type StemmaEdgeKind,
  type StemmaTransmissionEdge,
  type StemmaWitnessKind,
  type StemmaWitnessNode,
} from "@modelscript/diagram";
import {
  buildCliodynamicsModel,
  buildHistoricalEpidemicModel,
  buildLinguisticCompetitionModel,
  ChronologyTheoryOracle,
  computeHarrisTransitiveReduction,
  detectContamination,
  parseEdtfInterval,
  StandoffGraphArena,
  StratigraphyTheoryOracle,
  summarizeHumanitiesDaeModel,
  TextualCriticismOracle,
  type CliodynamicsParams,
  type EdtfInterval,
  type HarrisEdge,
  type HistoricalEpidemicParams,
  type HumanitiesDaeModelSummary,
  type LinguisticCompetitionParams,
  type StandoffEdgeRecord,
  type StandoffSpanRecord,
  type StemmaEdge,
} from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError, isCliError } from "../util/cli-error.js";
import { writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

export type HumanitiesAction = "chronology" | "harris" | "stemma" | "standoff" | "quant";

export const VALID_HUMANITIES_ACTIONS: readonly HumanitiesAction[] = [
  "chronology",
  "harris",
  "stemma",
  "standoff",
  "quant",
];

export type HumanitiesQuantModelKind = "cliodynamics" | "epidemic" | "linguistic";

export interface HumanitiesActionOptions {
  json?: boolean | string | undefined;
  out?: string | undefined;
  svg?: string | boolean | undefined;
  theme?: HumanitiesTheme | undefined;
  start?: number | undefined;
  end?: number | undefined;
  layer?: string | undefined;
  mode?: "overlap" | "contain" | "both" | undefined;
  params?: Record<string, number> | undefined;
}

export interface HumanitiesActionResult {
  action: HumanitiesAction;
  passed: boolean;
  exitCode: number;
  data: unknown;
  text: string;
}

const HUMANITIES_HELP_TEXT = [
  "Usage: msx humanities <action> [target] [options]",
  "",
  "Actions:",
  "  chronology   Verify EDTF dates & Allen/lifespan relations (ChronologyTheoryOracle)",
  "  harris       Verify Harris Matrix stratigraphy & transitive reduction (--svg supported)",
  "  stemma       Verify stemma codicum DAG & contamination (--svg supported)",
  "  standoff     Query overlapping/contained spans in StandoffGraphArena",
  "  quant        Build & summarize cliodynamics | epidemic | linguistic DAE models",
  "",
  "Options:",
  "  --json [payload]   Emit JSON output, or supply an inline JSON payload string",
  "  --out, -o <file>   Write output to <file>",
  "  --svg [file]       Render Harris Matrix or Stemma SVG (optionally write to <file>)",
  "  --theme <mode>     SVG theme: light | dark (default: light)",
  "  --help, -h         Show this help message",
].join("\n");

function assertValidAction(action: string): HumanitiesAction {
  if ((VALID_HUMANITIES_ACTIONS as readonly string[]).includes(action)) {
    return action as HumanitiesAction;
  }
  throw new Error(`[humanities] Unknown action '${action}'. Valid actions: ${VALID_HUMANITIES_ACTIONS.join(", ")}.`);
}

function resolvePayloadText(
  target: string | undefined,
  opts: HumanitiesActionOptions,
  action: HumanitiesAction,
): { content: string; sourcePath?: string | undefined; inlineFromJsonOpt: boolean } {
  const inlineOpt = typeof opts.json === "string" ? opts.json.trim() : "";
  const rawTarget = target?.trim();

  if (rawTarget) {
    const resolved = path.resolve(process.cwd(), rawTarget);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return {
        content: fs.readFileSync(resolved, "utf-8"),
        sourcePath: resolved,
        inlineFromJsonOpt: false,
      };
    }
    if (rawTarget.startsWith("{") || rawTarget.startsWith("[")) {
      return { content: rawTarget, inlineFromJsonOpt: false };
    }
    if (inlineOpt.length > 0) {
      return { content: inlineOpt, inlineFromJsonOpt: true };
    }
    throw new Error(`[humanities] Input file not found for '${action}': ${resolved}`);
  }

  if (inlineOpt.length > 0) {
    return { content: inlineOpt, inlineFromJsonOpt: true };
  }

  throw new Error(`[humanities] Input file path or --json payload is required for '${action}'.`);
}

function parseJsonInput(
  target: string | undefined,
  opts: HumanitiesActionOptions,
  action: HumanitiesAction,
): { payload: unknown; inlineFromJsonOpt: boolean } {
  const { content, inlineFromJsonOpt } = resolvePayloadText(target, opts, action);
  try {
    return { payload: JSON.parse(content), inlineFromJsonOpt };
  } catch (err) {
    throw new Error(
      `[humanities] Invalid JSON input for '${action}': ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`[humanities] Expected JSON object for ${context}.`);
  }
  return value as Record<string, unknown>;
}

function writeOptionalSvgFile(svg: string, svgOpt: string | boolean | undefined): string | undefined {
  if (typeof svgOpt === "string" && svgOpt.trim().length > 0) {
    const resolvedSvg = path.resolve(process.cwd(), svgOpt.trim());
    fs.mkdirSync(path.dirname(resolvedSvg), { recursive: true });
    fs.writeFileSync(resolvedSvg, svg, "utf-8");
    return resolvedSvg;
  }
  return undefined;
}

function handleChronologyAction(target: string | undefined, opts: HumanitiesActionOptions): HumanitiesActionResult {
  const { payload, inlineFromJsonOpt } = parseJsonInput(target, opts, "chronology");
  const useJson = Boolean(opts.json) || inlineFromJsonOpt;
  const obj = asRecord(payload, "'chronology'");

  const rawEntities = Array.isArray(obj["entities"]) ? obj["entities"] : [];
  if (rawEntities.length === 0) {
    throw new Error("[humanities] 'chronology' requires a non-empty 'entities' array.");
  }

  const oracle = new ChronologyTheoryOracle();
  const parsedEdtf: Record<string, EdtfInterval> = {};
  let litId = 1;

  for (const item of rawEntities) {
    const ent = asRecord(item, "chronology entity");
    const id = typeof ent["id"] === "string" ? ent["id"].trim() : "";
    if (!id) {
      throw new Error("[humanities] Each chronology entity requires a non-empty string 'id'.");
    }
    if (typeof ent["edtf"] === "string") {
      const parsed = parseEdtfInterval(ent["edtf"]);
      if (!parsed) {
        throw new Error(`[humanities] Invalid EDTF expression '${ent["edtf"]}' for entity '${id}'.`);
      }
      parsedEdtf[id] = parsed;
      oracle.assertLiteral({
        id: litId++,
        predicate: "edtfSpan",
        args: [id, ent["edtf"]],
      });
    }
    if (typeof ent["minYear"] === "number" || typeof ent["maxYear"] === "number") {
      const minYear = typeof ent["minYear"] === "number" ? ent["minYear"] : Number.NEGATIVE_INFINITY;
      const maxYear = typeof ent["maxYear"] === "number" ? ent["maxYear"] : Number.POSITIVE_INFINITY;
      oracle.assertLiteral({
        id: litId++,
        predicate: "entitySpan",
        args: [id, minYear, maxYear],
      });
    }
  }

  const rawRelations = Array.isArray(obj["relations"]) ? obj["relations"] : [];
  for (const item of rawRelations) {
    const rel = asRecord(item, "chronology relation");
    const kind = rel["kind"];
    const a = rel["a"];
    const b = rel["b"];
    if (
      (kind !== "before" && kind !== "during" && kind !== "withinLifespan") ||
      typeof a !== "string" ||
      typeof b !== "string"
    ) {
      throw new Error(
        "[humanities] Each chronology relation requires kind ('before' | 'during' | 'withinLifespan') and string 'a', 'b'.",
      );
    }
    oracle.assertLiteral({
      id: litId++,
      predicate: kind,
      args: [a, b],
    });
  }

  const result = oracle.checkSat();
  const intervals = oracle.getModel();
  const data = {
    isSat: result.isSat,
    intervals,
    parsedEdtf,
    conflict: result.conflict ?? null,
  };

  const text = useJson
    ? JSON.stringify(data, null, 2)
    : result.isSat
      ? `[PASS] Chronology consistent (${Object.keys(intervals).length} entity interval(s), ${rawRelations.length} relation(s)).`
      : `[FAIL] Chronology inconsistent: ${result.conflict?.explanation ?? "conflicting temporal constraints"}.`;

  return {
    action: "chronology",
    passed: result.isSat,
    exitCode: result.isSat ? 0 : 1,
    data,
    text,
  };
}

function handleHarrisAction(target: string | undefined, opts: HumanitiesActionOptions): HumanitiesActionResult {
  const { payload, inlineFromJsonOpt } = parseJsonInput(target, opts, "harris");
  const useJson = opts.json === true || inlineFromJsonOpt;
  const obj = asRecord(payload, "'harris'");

  const rawUnits = Array.isArray(obj["units"]) ? obj["units"] : Array.isArray(obj["contexts"]) ? obj["contexts"] : [];
  if (rawUnits.length === 0) {
    throw new Error("[humanities] 'harris' requires a non-empty 'units' (or 'contexts') array.");
  }

  const rawEdges = Array.isArray(obj["edges"]) ? obj["edges"] : Array.isArray(obj["relations"]) ? obj["relations"] : [];

  const oracle = new StratigraphyTheoryOracle();
  let litId = 1;
  const unitIds: string[] = [];
  const diagramContexts: HarrisContextNode[] = [];

  for (const item of rawUnits) {
    if (typeof item === "string") {
      unitIds.push(item);
      oracle.assertLiteral({ id: litId++, predicate: "stratUnit", args: [item] });
      diagramContexts.push({ id: item, unitNumber: item });
      continue;
    }
    const unit = asRecord(item, "Harris unit");
    const id = typeof unit["id"] === "string" ? unit["id"].trim() : "";
    if (!id) {
      throw new Error("[humanities] Each Harris unit requires a non-empty string 'id'.");
    }
    unitIds.push(id);
    oracle.assertLiteral({ id: litId++, predicate: "stratUnit", args: [id] });
    if (typeof unit["minYear"] === "number" || typeof unit["maxYear"] === "number") {
      oracle.assertLiteral({
        id: litId++,
        predicate: "unitDate",
        args: [
          id,
          typeof unit["minYear"] === "number" ? unit["minYear"] : Number.NEGATIVE_INFINITY,
          typeof unit["maxYear"] === "number" ? unit["maxYear"] : Number.POSITIVE_INFINITY,
        ],
      });
    }
    diagramContexts.push({
      id,
      unitNumber: typeof unit["unitNumber"] === "string" ? unit["unitNumber"] : id,
      label: typeof unit["label"] === "string" ? unit["label"] : undefined,
      type: typeof unit["type"] === "string" ? (unit["type"] as HarrisUnitType) : undefined,
      period: typeof unit["period"] === "string" ? unit["period"] : undefined,
      elevation: typeof unit["elevation"] === "string" ? unit["elevation"] : undefined,
      finds: Array.isArray(unit["finds"])
        ? (unit["finds"].filter((f) => typeof f === "string") as string[])
        : undefined,
    });
  }

  const orderEdges: HarrisEdge[] = [];
  const diagramRelations: HarrisStratigraphicEdge[] = [];

  for (const item of rawEdges) {
    const edge = asRecord(item, "Harris edge");
    const upper =
      typeof edge["upper"] === "string" ? edge["upper"] : typeof edge["from"] === "string" ? edge["from"] : "";
    const lower = typeof edge["lower"] === "string" ? edge["lower"] : typeof edge["to"] === "string" ? edge["to"] : "";
    const rawKind =
      typeof edge["kind"] === "string"
        ? edge["kind"]
        : typeof edge["relation"] === "string"
          ? edge["relation"]
          : "above";

    if (!upper || !lower) {
      throw new Error("[humanities] Each Harris edge requires 'upper'/'from' and 'lower'/'to' unit IDs.");
    }

    const predicate =
      rawKind === "equal" || rawKind === "equals" || rawKind === "contemporary"
        ? "equalContext"
        : rawKind === "cuts"
          ? "cuts"
          : "above";

    oracle.assertLiteral({
      id: litId++,
      predicate,
      args: [upper, lower],
    });

    if (predicate === "above" || predicate === "cuts") {
      orderEdges.push({ upper, lower });
    }

    diagramRelations.push({
      from: upper,
      to: lower,
      relation: rawKind as HarrisRelationType,
      label: typeof edge["label"] === "string" ? edge["label"] : undefined,
    });
  }

  const result = oracle.checkSat();
  const reducedEdges = result.isSat ? computeHarrisTransitiveReduction(unitIds, orderEdges) : [];

  const shouldRenderSvg =
    Boolean(opts.svg) || (typeof opts.out === "string" && opts.out.toLowerCase().endsWith(".svg"));

  let svg: string | undefined;
  let svgPath: string | undefined;
  if (shouldRenderSvg) {
    const diagramInput: HarrisMatrixDiagramInput = {
      title: typeof obj["title"] === "string" ? obj["title"] : undefined,
      siteName: typeof obj["siteName"] === "string" ? obj["siteName"] : undefined,
      contexts: diagramContexts,
      relations: diagramRelations,
      transitiveReduction: true,
      theme: opts.theme ?? (obj["theme"] === "dark" ? "dark" : "light"),
    };
    svg = renderHarrisMatrixDiagramSvg(diagramInput, { theme: opts.theme });
    svgPath = writeOptionalSvgFile(svg, opts.svg);
  }

  const data = {
    isSat: result.isSat,
    unitCount: unitIds.length,
    inputEdgeCount: rawEdges.length,
    reducedEdges,
    conflict: result.conflict ?? null,
    ...(svg !== undefined ? { svg, ...(svgPath ? { svgPath } : {}) } : {}),
  };

  let text: string;
  if (useJson) {
    text = JSON.stringify(data, null, 2);
  } else if (svg !== undefined && ((opts.out && opts.out.toLowerCase().endsWith(".svg")) || opts.svg === true)) {
    text = svg;
  } else {
    const statusLine = result.isSat
      ? `[PASS] Harris Matrix valid (${unitIds.length} unit(s), ${reducedEdges.length} reduced edge(s) from ${orderEdges.length} ordering edge(s)).`
      : `[FAIL] Harris Matrix inconsistent: ${result.conflict?.explanation ?? "stratigraphic cycle or dating conflict"}.`;
    text = svgPath ? `${statusLine}\nRendered Harris Matrix SVG -> ${svgPath}` : statusLine;
  }

  return {
    action: "harris",
    passed: result.isSat,
    exitCode: result.isSat ? 0 : 1,
    data,
    text,
  };
}

function handleStemmaAction(target: string | undefined, opts: HumanitiesActionOptions): HumanitiesActionResult {
  const { payload, inlineFromJsonOpt } = parseJsonInput(target, opts, "stemma");
  const useJson = opts.json === true || inlineFromJsonOpt;
  const obj = asRecord(payload, "'stemma'");

  const rawWitnesses = Array.isArray(obj["witnesses"])
    ? obj["witnesses"]
    : Array.isArray(obj["nodes"])
      ? obj["nodes"]
      : [];
  if (rawWitnesses.length === 0) {
    throw new Error("[humanities] 'stemma' requires a non-empty 'witnesses' (or 'nodes') array.");
  }

  const rawEdges = Array.isArray(obj["stemmaEdges"])
    ? obj["stemmaEdges"]
    : Array.isArray(obj["edges"])
      ? obj["edges"]
      : [];

  const oracle = new TextualCriticismOracle();
  let litId = 1;
  const witnessIds: string[] = [];
  const diagramNodes: StemmaWitnessNode[] = [];

  for (const item of rawWitnesses) {
    if (typeof item === "string") {
      witnessIds.push(item);
      oracle.assertLiteral({ id: litId++, predicate: "witness", args: [item] });
      diagramNodes.push({ id: item, siglum: item, kind: "extant" });
      continue;
    }
    const w = asRecord(item, "stemma witness");
    const id = typeof w["id"] === "string" ? w["id"].trim() : typeof w["siglum"] === "string" ? w["siglum"].trim() : "";
    if (!id) {
      throw new Error("[humanities] Each stemma witness requires a non-empty 'id' or 'siglum'.");
    }
    const siglum = typeof w["siglum"] === "string" ? w["siglum"].trim() : id;
    witnessIds.push(id);
    oracle.assertLiteral({ id: litId++, predicate: "witness", args: [id] });
    diagramNodes.push({
      id,
      siglum,
      label: typeof w["label"] === "string" ? w["label"] : undefined,
      kind: typeof w["kind"] === "string" ? (w["kind"] as StemmaWitnessKind) : "extant",
      date: typeof w["date"] === "string" ? w["date"] : undefined,
      provenance: typeof w["provenance"] === "string" ? w["provenance"] : undefined,
      fragmentary: typeof w["fragmentary"] === "boolean" ? w["fragmentary"] : undefined,
    });
  }

  const stemmaEdges: StemmaEdge[] = [];
  const diagramEdges: StemmaTransmissionEdge[] = [];

  for (const item of rawEdges) {
    const edge = asRecord(item, "stemma edge");
    const parent =
      typeof edge["parent"] === "string" ? edge["parent"] : typeof edge["from"] === "string" ? edge["from"] : "";
    const child = typeof edge["child"] === "string" ? edge["child"] : typeof edge["to"] === "string" ? edge["to"] : "";
    if (!parent || !child) {
      throw new Error("[humanities] Each stemma edge requires 'parent'/'from' and 'child'/'to' witness IDs.");
    }
    oracle.assertLiteral({
      id: litId++,
      predicate: "stemmaEdge",
      args: [parent, child],
    });
    stemmaEdges.push({ parent, child });
    diagramEdges.push({
      from: parent,
      to: child,
      kind: typeof edge["kind"] === "string" ? (edge["kind"] as StemmaEdgeKind) : "descent",
      label: typeof edge["label"] === "string" ? edge["label"] : undefined,
      uncertain: typeof edge["uncertain"] === "boolean" ? edge["uncertain"] : undefined,
    });
  }

  const rawRefs = Array.isArray(obj["apparatusRefs"]) ? obj["apparatusRefs"] : [];
  for (const item of rawRefs) {
    const ref = asRecord(item, "apparatusRef");
    if (
      typeof ref["appId"] !== "string" ||
      typeof ref["siglum"] !== "string" ||
      typeof ref["startOffset"] !== "number" ||
      typeof ref["endOffset"] !== "number" ||
      typeof ref["textLength"] !== "number"
    ) {
      throw new Error("[humanities] Each apparatusRef requires appId, siglum, startOffset, endOffset, and textLength.");
    }
    oracle.assertLiteral({
      id: litId++,
      predicate: "apparatusRef",
      args: [ref["appId"], ref["siglum"], ref["startOffset"], ref["endOffset"], ref["textLength"]],
    });
  }

  const result = oracle.checkSat();
  const contaminatedWitnesses = detectContamination(stemmaEdges);

  const shouldRenderSvg =
    Boolean(opts.svg) || (typeof opts.out === "string" && opts.out.toLowerCase().endsWith(".svg"));

  let svg: string | undefined;
  let svgPath: string | undefined;
  if (shouldRenderSvg) {
    const diagramInput: StemmaDiagramInput = {
      title: typeof obj["title"] === "string" ? obj["title"] : undefined,
      tradition: typeof obj["tradition"] === "string" ? obj["tradition"] : undefined,
      nodes: diagramNodes,
      edges: diagramEdges,
      theme: opts.theme ?? (obj["theme"] === "dark" ? "dark" : "light"),
    };
    svg = renderStemmaDiagramSvg(diagramInput, { theme: opts.theme });
    svgPath = writeOptionalSvgFile(svg, opts.svg);
  }

  const data = {
    isSat: result.isSat,
    witnessCount: witnessIds.length,
    edgeCount: stemmaEdges.length,
    contaminatedWitnesses,
    conflict: result.conflict ?? null,
    ...(svg !== undefined ? { svg, ...(svgPath ? { svgPath } : {}) } : {}),
  };

  let text: string;
  if (useJson) {
    text = JSON.stringify(data, null, 2);
  } else if (svg !== undefined && ((opts.out && opts.out.toLowerCase().endsWith(".svg")) || opts.svg === true)) {
    text = svg;
  } else {
    const contamNote =
      contaminatedWitnesses.length > 0 ? `contaminated: [${contaminatedWitnesses.join(", ")}]` : "no contamination";
    const statusLine = result.isSat
      ? `[PASS] Stemma DAG acyclic (${witnessIds.length} witness(es), ${stemmaEdges.length} edge(s), ${contamNote}).`
      : `[FAIL] Stemma inconsistent: ${result.conflict?.explanation ?? "stemmatic cycle or bounds violation"}.`;
    text = svgPath ? `${statusLine}\nRendered Stemma SVG -> ${svgPath}` : statusLine;
  }

  return {
    action: "stemma",
    passed: result.isSat,
    exitCode: result.isSat ? 0 : 1,
    data,
    text,
  };
}

function handleStandoffAction(target: string | undefined, opts: HumanitiesActionOptions): HumanitiesActionResult {
  const { payload, inlineFromJsonOpt } = parseJsonInput(target, opts, "standoff");
  const useJson = opts.json === true || inlineFromJsonOpt;
  const obj = asRecord(payload, "'standoff'");

  const arena = new StandoffGraphArena();
  const textContent = typeof obj["text"] === "string" ? obj["text"] : "";
  if (textContent) {
    arena.setText(textContent);
  }

  const rawSpans = Array.isArray(obj["spans"]) ? obj["spans"] : [];
  let maxEnd = textContent.length;

  for (const item of rawSpans) {
    const sp = asRecord(item, "standoff span");
    const layer = typeof sp["layer"] === "string" ? sp["layer"] : "default";
    const kind = typeof sp["kind"] === "string" ? sp["kind"] : "span";
    const startOffset =
      typeof sp["start"] === "number" ? sp["start"] : typeof sp["startOffset"] === "number" ? sp["startOffset"] : -1;
    const endOffset =
      typeof sp["end"] === "number" ? sp["end"] : typeof sp["endOffset"] === "number" ? sp["endOffset"] : -1;
    const parentSpanId = typeof sp["parentSpanId"] === "number" ? sp["parentSpanId"] : -1;

    if (startOffset < 0 || endOffset < startOffset) {
      throw new Error(`[humanities] Invalid standoff span offsets [${startOffset}, ${endOffset}].`);
    }
    if (endOffset > maxEnd) maxEnd = endOffset;

    const layerId = arena.internLayer(layer);
    const kindId = arena.internKind(kind);
    arena.addSpan(layerId, kindId, startOffset, endOffset, parentSpanId);
  }

  const rawEdges = Array.isArray(obj["edges"]) ? obj["edges"] : [];
  const addedEdges: StandoffEdgeRecord[] = [];
  for (const item of rawEdges) {
    const edge = asRecord(item, "standoff edge");
    const kind = typeof edge["kind"] === "string" ? edge["kind"] : "rel";
    const sourceSpanId = edge["sourceSpanId"];
    const targetSpanId = edge["targetSpanId"];
    if (typeof sourceSpanId !== "number" || typeof targetSpanId !== "number") {
      throw new Error("[humanities] Standoff edge requires numeric 'sourceSpanId' and 'targetSpanId'.");
    }
    const kindId = arena.internKind(kind);
    const label = typeof edge["label"] === "string" ? edge["label"] : undefined;
    const id = arena.addEdge(kindId, sourceSpanId, targetSpanId, label);
    addedEdges.push({ id, kindId, sourceSpanId, targetSpanId, label });
  }

  const queryObj =
    obj["query"] && typeof obj["query"] === "object" && !Array.isArray(obj["query"])
      ? (obj["query"] as Record<string, unknown>)
      : {};
  const qStart = opts.start ?? (typeof queryObj["start"] === "number" ? queryObj["start"] : 0);
  const qEnd = opts.end ?? (typeof queryObj["end"] === "number" ? queryObj["end"] : maxEnd);
  const qLayer = opts.layer ?? (typeof queryObj["layer"] === "string" ? queryObj["layer"] : undefined);
  const qMode =
    opts.mode ??
    (queryObj["mode"] === "overlap" || queryObj["mode"] === "contain" || queryObj["mode"] === "both"
      ? queryObj["mode"]
      : "both");

  const layerIdFilter = qLayer !== undefined ? arena.internLayer(qLayer) : undefined;
  const overlapping: StandoffSpanRecord[] =
    qMode === "overlap" || qMode === "both" ? arena.queryOverlappingSpans(qStart, qEnd, layerIdFilter) : [];
  const contained: StandoffSpanRecord[] =
    qMode === "contain" || qMode === "both" ? arena.queryContainedSpans(qStart, qEnd, layerIdFilter) : [];

  const data = {
    stats: arena.stats(),
    query: { start: qStart, end: qEnd, ...(qLayer !== undefined ? { layer: qLayer } : {}), mode: qMode },
    overlapping,
    contained,
    edges: addedEdges,
  };

  const text = useJson
    ? JSON.stringify(data, null, 2)
    : `[PASS] StandoffGraphArena (${data.stats.spanCount} span(s), ${data.stats.edgeCount} edge(s)) query [${qStart}, ${qEnd}]: ${overlapping.length} overlapping, ${contained.length} contained.`;

  return {
    action: "standoff",
    passed: true,
    exitCode: 0,
    data,
    text,
  };
}

function handleQuantAction(target: string | undefined, opts: HumanitiesActionOptions): HumanitiesActionResult {
  let modelKind: HumanitiesQuantModelKind | undefined;
  let mergedParams: Record<string, number> = { ...(opts.params ?? {}) };
  let inlineFromJsonOpt = false;

  const rawTarget = target?.trim();
  if (rawTarget === "cliodynamics" || rawTarget === "epidemic" || rawTarget === "linguistic") {
    modelKind = rawTarget;
    if (typeof opts.json === "string" && opts.json.trim().length > 0) {
      inlineFromJsonOpt = true;
      const parsed = JSON.parse(opts.json) as unknown;
      const paramObj = asRecord(parsed, "quant params");
      for (const [k, v] of Object.entries(paramObj)) {
        if (typeof v === "number") mergedParams[k] = v;
      }
    }
  } else {
    const parsedRes = parseJsonInput(target, opts, "quant");
    inlineFromJsonOpt = parsedRes.inlineFromJsonOpt;
    const obj = asRecord(parsedRes.payload, "'quant'");
    const rawModel = obj["model"];
    if (rawModel !== "cliodynamics" && rawModel !== "epidemic" && rawModel !== "linguistic") {
      throw new Error("[humanities] 'quant' requires model 'cliodynamics', 'epidemic', or 'linguistic'.");
    }
    modelKind = rawModel;
    if (obj["params"] && typeof obj["params"] === "object" && !Array.isArray(obj["params"])) {
      const fileParams: Record<string, number> = {};
      for (const [k, v] of Object.entries(obj["params"] as Record<string, unknown>)) {
        if (typeof v === "number") fileParams[k] = v;
      }
      mergedParams = { ...fileParams, ...mergedParams };
    }
  }

  const useJson = opts.json === true || inlineFromJsonOpt;

  let summary: HumanitiesDaeModelSummary;
  switch (modelKind) {
    case "cliodynamics":
      summary = summarizeHumanitiesDaeModel(buildCliodynamicsModel(mergedParams as CliodynamicsParams));
      break;
    case "epidemic":
      summary = summarizeHumanitiesDaeModel(buildHistoricalEpidemicModel(mergedParams as HistoricalEpidemicParams));
      break;
    case "linguistic":
      summary = summarizeHumanitiesDaeModel(
        buildLinguisticCompetitionModel(mergedParams as LinguisticCompetitionParams),
      );
      break;
  }

  const data = {
    model: modelKind,
    summary,
  };

  const paramStr = summary.parameters.map((p) => `${p.name}=${p.value}`).join(", ");
  const stateStr = summary.states.map((s) => `${s.name}(0)=${s.startValue}`).join(", ");
  const text = useJson
    ? JSON.stringify(data, null, 2)
    : `[PASS] Built ${summary.name} (${summary.variableCount} variables, ${summary.equationCount} equations)\n  States: ${stateStr}\n  Parameters: ${paramStr}`;

  return {
    action: "quant",
    passed: true,
    exitCode: 0,
    data,
    text,
  };
}

/**
 * Pure programmatic handler for all `msx humanities <action>` subcommands.
 */
export function runHumanitiesAction(
  action: HumanitiesAction | string,
  target?: string,
  opts: HumanitiesActionOptions = {},
): HumanitiesActionResult {
  const typedAction = assertValidAction(action);

  switch (typedAction) {
    case "chronology":
      return handleChronologyAction(target, opts);
    case "harris":
      return handleHarrisAction(target, opts);
    case "stemma":
      return handleStemmaAction(target, opts);
    case "standoff":
      return handleStandoffAction(target, opts);
    case "quant":
      return handleQuantAction(target, opts);
  }
}

/**
 * Parses CLI argument arrays and executes `msx humanities <action> ...`, returning an exit code.
 */
export async function runHumanitiesCommand(args: string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HUMANITIES_HELP_TEXT);
    return 0;
  }
  if (args.length === 0) {
    console.error(HUMANITIES_HELP_TEXT);
    return 1;
  }

  let action: string | undefined;
  let target: string | undefined;
  let jsonOpt: boolean | string | undefined;
  let outOpt: string | undefined;
  let svgOpt: string | boolean | undefined;
  let themeOpt: HumanitiesTheme | undefined;
  let startOpt: number | undefined;
  let endOpt: number | undefined;
  let layerOpt: string | undefined;
  let modeOpt: "overlap" | "contain" | "both" | undefined;
  const quantParams: Record<string, number> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-") && (next.startsWith("{") || next.startsWith("["))) {
        jsonOpt = next;
        i++;
      } else if (jsonOpt === undefined) {
        jsonOpt = true;
      }
      continue;
    }
    if (arg.startsWith("--json=")) {
      const val = arg.slice("--json=".length);
      jsonOpt = val.length > 0 ? val : true;
      continue;
    }
    if (arg === "--out" || arg === "-o" || arg === "--output") {
      const next = args[i + 1];
      if (next === undefined) {
        console.error(`[humanities] Option '${arg}' requires a file path.`);
        return 1;
      }
      outOpt = next;
      i++;
      continue;
    }
    if (arg.startsWith("--out=")) {
      outOpt = arg.slice("--out=".length);
      continue;
    }
    if (arg === "--svg") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-") && action !== undefined) {
        svgOpt = next;
        i++;
      } else {
        svgOpt = true;
      }
      continue;
    }
    if (arg.startsWith("--svg=")) {
      const val = arg.slice("--svg=".length);
      svgOpt = val.length > 0 ? val : true;
      continue;
    }
    if (arg === "--theme") {
      const next = args[i + 1];
      if (next === "dark" || next === "light") {
        themeOpt = next;
        i++;
        continue;
      }
      console.error("[humanities] Option '--theme' must be 'light' or 'dark'.");
      return 1;
    }
    if (arg.startsWith("--theme=")) {
      const val = arg.slice("--theme=".length);
      if (val === "dark" || val === "light") {
        themeOpt = val;
        continue;
      }
      console.error("[humanities] Option '--theme' must be 'light' or 'dark'.");
      return 1;
    }
    if (arg === "--start" && args[i + 1] !== undefined) {
      startOpt = Number(args[++i]);
      continue;
    }
    if (arg === "--end" && args[i + 1] !== undefined) {
      endOpt = Number(args[++i]);
      continue;
    }
    if (arg === "--layer" && args[i + 1] !== undefined) {
      layerOpt = args[++i];
      continue;
    }
    if (arg === "--mode" && args[i + 1] !== undefined) {
      const m = args[++i];
      if (m === "overlap" || m === "contain" || m === "both") {
        modeOpt = m;
      }
      continue;
    }
    if (arg.startsWith("--") && args[i + 1] !== undefined) {
      const paramKey = arg.slice(2);
      const numVal = Number(args[i + 1]);
      if (Number.isFinite(numVal)) {
        quantParams[paramKey] = numVal;
        i++;
        continue;
      }
    }
    if (!arg.startsWith("-")) {
      if (action === undefined) {
        action = arg;
      } else if (target === undefined) {
        target = arg;
      }
    }
  }

  if (!action) {
    console.error(HUMANITIES_HELP_TEXT);
    return 1;
  }

  try {
    const result = runHumanitiesAction(action, target, {
      json: jsonOpt,
      out: outOpt,
      svg: svgOpt,
      theme: themeOpt,
      start: startOpt,
      end: endOpt,
      layer: layerOpt,
      mode: modeOpt,
      params: Object.keys(quantParams).length > 0 ? quantParams : undefined,
    });

    writeOrPreviewTextOutput(result.text, outOpt, {
      writtenMessage: (_resolvedPath, rawOut) => `[humanities] Saved ${action} output to: ${rawOut}`,
    });

    return result.exitCode;
  } catch (err: unknown) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export const HumanitiesCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "humanities <action> [target]",
  describe:
    "Verify historical chronologies, Harris Matrices, textual stemmata, standoff annotations, and quantitative humanities DAE models",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Humanities verification or modeling action",
        type: "string",
        choices: VALID_HUMANITIES_ACTIONS,
        demandOption: true,
      })
      .positional("target", {
        description: "Input JSON file path, inline JSON, or model name ('cliodynamics' | 'epidemic' | 'linguistic')",
        type: "string",
      })
      .option("json", {
        description: "Emit structured JSON output, or pass an inline JSON payload string",
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path",
        type: "string",
      })
      .option("svg", {
        description: "Render Harris Matrix or Stemma SVG (optionally pass output file path)",
      })
      .option("theme", {
        description: "SVG theme for 'harris' and 'stemma'",
        choices: ["light", "dark"] as const,
        default: "light" as const,
      })
      .option("start", {
        description: "Query start offset for 'standoff'",
        type: "number",
      })
      .option("end", {
        description: "Query end offset for 'standoff'",
        type: "number",
      })
      .option("layer", {
        description: "Optional layer filter for 'standoff'",
        type: "string",
      })
      .option("mode", {
        description: "Query mode for 'standoff'",
        choices: ["overlap", "contain", "both"] as const,
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const target = argv["target"] as string | undefined;
    const outPath = argv["out"] as string | undefined;
    const jsonRaw = argv["json"];
    const jsonOpt = typeof jsonRaw === "string" || typeof jsonRaw === "boolean" ? jsonRaw : undefined;
    const svgRaw = argv["svg"];
    const svgOpt = typeof svgRaw === "string" || typeof svgRaw === "boolean" ? svgRaw : undefined;
    const modeRaw = argv["mode"];
    const modeOpt = modeRaw === "overlap" || modeRaw === "contain" || modeRaw === "both" ? modeRaw : undefined;

    try {
      const result = runHumanitiesAction(action, target, {
        json: jsonOpt,
        out: outPath,
        svg: svgOpt,
        theme: argv["theme"] === "dark" ? "dark" : argv["theme"] === "light" ? "light" : undefined,
        start: typeof argv["start"] === "number" ? argv["start"] : undefined,
        end: typeof argv["end"] === "number" ? argv["end"] : undefined,
        layer: typeof argv["layer"] === "string" ? argv["layer"] : undefined,
        mode: modeOpt,
      });

      writeOrPreviewTextOutput(result.text, outPath, {
        writtenMessage: (_resolvedPath, rawOut) => `[humanities] Saved ${action} output to: ${rawOut}`,
      });

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    } catch (err: unknown) {
      if (isCliError(err)) throw err;
      throw new CliError(`Error: ${err instanceof Error ? err.message : String(err)}`, {
        exitCode: 1,
        code: "HUMANITIES_ERROR",
        cause: err,
      });
    }
  },
};

export default HumanitiesCommand;
