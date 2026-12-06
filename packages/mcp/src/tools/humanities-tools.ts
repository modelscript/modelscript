// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MCP tools for deterministic digital humanities & scholarly verification:
 *   1. `verify_chronology` — EDTF interval & Allen temporal relation consistency via ChronologyTheoryOracle
 *   2. `verify_harris_matrix` — Archaeological stratigraphy DAG & Harris Matrix transitive reduction
 *   3. `verify_stemma_apparatus` — Stemmatological DAG, contamination detection, & apparatus bounds
 *   4. `verify_music_counterpoint` — Exact rational meter & first-species counterpoint verification
 *   5. `query_standoff_spans` — Linear-memory standoff annotation graph indexing & interval queries
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ChronologyTheoryOracle,
  computeHarrisTransitiveReduction,
  detectContamination,
  MusicTheoryOracle,
  parseEdtfInterval,
  StandoffGraphArena,
  StratigraphyTheoryOracle,
  TextualCriticismOracle,
} from "@modelscript/runtime";
import { z } from "zod";
import type { ServerContext } from "../types.js";

function jsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

/**
 * Registers the 5 deterministic scholarly verification MCP tools for digital humanities
 * on the provided MCP server.
 */
export function registerHumanitiesTools(server: McpServer, _ctx?: ServerContext): void {
  // ── 1. verify_chronology ─────────────────────────────────────────────
  server.tool(
    "verify_chronology",
    "Verify chronological consistency of historical entities (via EDTF strings or numeric year bounds) and Allen temporal relations ('before', 'during', 'withinLifespan') using ChronologyTheoryOracle.",
    {
      entities: z
        .array(
          z.object({
            id: z.string().min(1).describe("Unique entity or event identifier"),
            edtf: z.string().optional().describe("Optional EDTF Level 0/1/2 date or interval string"),
            minYear: z.number().optional().describe("Optional lower bound year (inclusive)"),
            maxYear: z.number().optional().describe("Optional upper bound year (inclusive)"),
          }),
        )
        .describe("Historical entities or events with optional EDTF or year-interval bounds"),
      relations: z
        .array(
          z.object({
            kind: z.enum(["before", "during", "withinLifespan"]).describe("Temporal relation kind"),
            a: z.string().min(1).describe("Source entity ID"),
            b: z.string().min(1).describe("Target entity ID"),
          }),
        )
        .optional()
        .describe("Optional Allen / biographical temporal relations between entities"),
    },
    async ({ entities, relations }) => {
      try {
        const oracle = new ChronologyTheoryOracle();
        let litId = 1;

        for (const entity of entities) {
          if (entity.edtf !== undefined) {
            const parsed = parseEdtfInterval(entity.edtf);
            if (!parsed) {
              return errorResult(
                `verify_chronology error: Invalid EDTF expression '${entity.edtf}' for '${entity.id}'`,
              );
            }
            oracle.assertLiteral({
              id: litId++,
              predicate: "edtfSpan",
              args: [entity.id, entity.edtf],
            });
          }
          if (entity.minYear !== undefined || entity.maxYear !== undefined) {
            const minYear = entity.minYear ?? Number.NEGATIVE_INFINITY;
            const maxYear = entity.maxYear ?? Number.POSITIVE_INFINITY;
            oracle.assertLiteral({
              id: litId++,
              predicate: "entitySpan",
              args: [entity.id, minYear, maxYear],
            });
          }
        }

        for (const rel of relations ?? []) {
          oracle.assertLiteral({
            id: litId++,
            predicate: rel.kind,
            args: [rel.a, rel.b],
          });
        }

        const result = oracle.checkSat();
        const intervals = oracle.getModel();

        return jsonResult({
          isSat: result.isSat,
          intervals,
          conflict: result.conflict ?? null,
        });
      } catch (err: unknown) {
        return errorResult(`verify_chronology error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 2. verify_harris_matrix ──────────────────────────────────────────
  server.tool(
    "verify_harris_matrix",
    "Verify archaeological stratigraphic consistency (cycles, cuts, equalities, and dating bounds) using StratigraphyTheoryOracle and compute the Harris Matrix transitive reduction.",
    {
      units: z
        .array(
          z.object({
            id: z.string().min(1).describe("Stratigraphic context or deposit unit ID"),
            minYear: z.number().optional().describe("Optional terminus post quem (earliest year)"),
            maxYear: z.number().optional().describe("Optional terminus ante quem (latest year)"),
          }),
        )
        .describe("Stratigraphic units with optional TPQ/TAQ dating bounds"),
      edges: z
        .array(
          z.object({
            kind: z.enum(["above", "cuts", "equal"]).describe("Stratigraphic relationship kind"),
            upper: z.string().min(1).describe("Stratigraphically later / upper unit ID"),
            lower: z.string().min(1).describe("Stratigraphically earlier / lower unit ID"),
          }),
        )
        .describe("Stratigraphic edges between units"),
    },
    async ({ units, edges }) => {
      try {
        const oracle = new StratigraphyTheoryOracle();
        let litId = 1;

        for (const unit of units) {
          oracle.assertLiteral({
            id: litId++,
            predicate: "stratUnit",
            args: [unit.id],
          });
          if (unit.minYear !== undefined || unit.maxYear !== undefined) {
            oracle.assertLiteral({
              id: litId++,
              predicate: "unitDate",
              args: [unit.id, unit.minYear ?? Number.NEGATIVE_INFINITY, unit.maxYear ?? Number.POSITIVE_INFINITY],
            });
          }
        }

        const orderEdges: Array<{ upper: string; lower: string }> = [];
        for (const edge of edges) {
          const predicate = edge.kind === "equal" ? "equalContext" : edge.kind;
          oracle.assertLiteral({
            id: litId++,
            predicate,
            args: [edge.upper, edge.lower],
          });
          if (edge.kind === "above" || edge.kind === "cuts") {
            orderEdges.push({ upper: edge.upper, lower: edge.lower });
          }
        }

        const result = oracle.checkSat();
        const unitIds = units.map((u) => u.id);
        const reducedEdges = result.isSat ? computeHarrisTransitiveReduction(unitIds, orderEdges) : [];

        return jsonResult({
          isSat: result.isSat,
          reducedEdges,
          conflict: result.conflict ?? null,
        });
      } catch (err: unknown) {
        return errorResult(`verify_harris_matrix error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 3. verify_stemma_apparatus ───────────────────────────────────────
  server.tool(
    "verify_stemma_apparatus",
    "Verify textual stemma DAG acyclicity, critical apparatus span bounds, and horizontal contamination across manuscript witnesses using TextualCriticismOracle.",
    {
      witnesses: z.array(z.string().min(1)).describe("Declared witness sigla (e.g., ['A', 'B', 'C'])"),
      stemmaEdges: z
        .array(
          z.object({
            parent: z.string().min(1).describe("Exemplar / ancestor witness siglum"),
            child: z.string().min(1).describe("Descendant witness siglum"),
          }),
        )
        .optional()
        .describe("Optional directed stemmatic transmission edges"),
      apparatusRefs: z
        .array(
          z.object({
            appId: z.string().min(1).describe("Critical apparatus entry ID"),
            siglum: z.string().min(1).describe("Witness siglum referenced by this apparatus entry"),
            startOffset: z.number().int().describe("0-based UTF-16 start offset in witness text"),
            endOffset: z.number().int().describe("0-based UTF-16 exclusive end offset in witness text"),
            textLength: z.number().int().describe("Total length of the witness text"),
          }),
        )
        .optional()
        .describe("Optional critical apparatus span references to validate against witness text lengths"),
    },
    async ({ witnesses, stemmaEdges, apparatusRefs }) => {
      try {
        const oracle = new TextualCriticismOracle();
        let litId = 1;

        for (const siglum of witnesses) {
          oracle.assertLiteral({
            id: litId++,
            predicate: "witness",
            args: [siglum],
          });
        }

        const edges = stemmaEdges ?? [];
        for (const edge of edges) {
          oracle.assertLiteral({
            id: litId++,
            predicate: "stemmaEdge",
            args: [edge.parent, edge.child],
          });
        }

        for (const ref of apparatusRefs ?? []) {
          oracle.assertLiteral({
            id: litId++,
            predicate: "apparatusRef",
            args: [ref.appId, ref.siglum, ref.startOffset, ref.endOffset, ref.textLength],
          });
        }

        const result = oracle.checkSat();
        const contaminatedWitnesses = detectContamination(edges);

        return jsonResult({
          isSat: result.isSat,
          contaminatedWitnesses,
          conflict: result.conflict ?? null,
        });
      } catch (err: unknown) {
        return errorResult(`verify_stemma_apparatus error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 4. verify_music_counterpoint ─────────────────────────────────────
  server.tool(
    "verify_music_counterpoint",
    "Verify exact rational measure durations against time signatures and first-species voice-leading counterpoint rules (parallel fifths/octaves) using MusicTheoryOracle.",
    {
      measures: z
        .array(
          z.object({
            id: z.string().min(1).describe("Measure identifier"),
            timeSigNum: z.number().int().positive().describe("Time signature numerator"),
            timeSigDen: z.number().int().positive().describe("Time signature denominator"),
            noteDurations: z
              .array(z.tuple([z.number().int().nonnegative(), z.number().int().positive()]))
              .describe("Array of [numerator, denominator] rational note/rest durations in the measure"),
          }),
        )
        .optional()
        .describe("Optional measures with rational time signatures and note durations"),
      voiceSteps: z
        .array(
          z.object({
            measureId: z.string().min(1).describe("Measure identifier"),
            voiceA: z.string().min(1).describe("First voice identifier"),
            voiceB: z.string().min(1).describe("Second voice identifier"),
            prevPitchA: z.number().describe("Previous MIDI pitch of voice A"),
            prevPitchB: z.number().describe("Previous MIDI pitch of voice B"),
            currPitchA: z.number().describe("Current MIDI pitch of voice A"),
            currPitchB: z.number().describe("Current MIDI pitch of voice B"),
          }),
        )
        .optional()
        .describe("Optional pairwise voice transitions to check for counterpoint violations"),
    },
    async ({ measures, voiceSteps }) => {
      try {
        const oracle = new MusicTheoryOracle();
        let litId = 1;

        for (const measure of measures ?? []) {
          oracle.assertLiteral({
            id: litId++,
            predicate: "measureDuration",
            args: [measure.id, measure.timeSigNum, measure.timeSigDen, measure.noteDurations],
          });
        }

        for (const step of voiceSteps ?? []) {
          oracle.assertLiteral({
            id: litId++,
            predicate: "voiceStep",
            args: [
              step.measureId,
              step.voiceA,
              step.voiceB,
              step.prevPitchA,
              step.prevPitchB,
              step.currPitchA,
              step.currPitchB,
            ],
          });
        }

        const result = oracle.checkSat();

        return jsonResult({
          isSat: result.isSat,
          conflict: result.conflict ?? null,
        });
      } catch (err: unknown) {
        return errorResult(`verify_music_counterpoint error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 5. query_standoff_spans ──────────────────────────────────────────
  server.tool(
    "query_standoff_spans",
    "Populate a linear-memory StandoffGraphArena with multi-layer standoff annotations and execute overlap or containment interval queries.",
    {
      text: z.string().describe("Base primary-source text anchored by standoff spans"),
      spans: z
        .array(
          z.object({
            layer: z.string().min(1).describe("Annotation layer name (e.g., 'tei', 'ner', 'syntax')"),
            kind: z.string().min(1).describe("Annotation tag or category kind"),
            startOffset: z.number().int().nonnegative().describe("Start character offset (inclusive)"),
            endOffset: z.number().int().nonnegative().describe("End character offset (exclusive)"),
            parentIdx: z.number().int().nonnegative().optional().describe("Optional parent span index"),
          }),
        )
        .describe("Standoff annotation spans referencing offsets in `text`"),
      queryStart: z.number().int().nonnegative().describe("Query range start offset (inclusive)"),
      queryEnd: z.number().int().nonnegative().describe("Query range end offset (exclusive)"),
      layer: z.string().optional().describe("Optional layer filter"),
      mode: z.enum(["overlap", "contained"]).optional().describe("Query mode: 'overlap' (default) or 'contained'"),
    },
    async ({ text, spans, queryStart, queryEnd, layer, mode }) => {
      try {
        const arena = new StandoffGraphArena();
        arena.setText(text);

        const idToLayer = new Map<number, string>();
        const idToKind = new Map<number, string>();

        for (const span of spans) {
          if (span.endOffset > text.length) {
            return errorResult(
              `query_standoff_spans error: Span [${span.startOffset}, ${span.endOffset}] exceeds text length ${text.length}`,
            );
          }
          const layerId = arena.internLayer(span.layer);
          const kindId = arena.internKind(span.kind);
          idToLayer.set(layerId, span.layer);
          idToKind.set(kindId, span.kind);
          arena.addSpan(layerId, kindId, span.startOffset, span.endOffset, span.parentIdx ?? -1);
        }

        const filterLayerId = layer !== undefined ? arena.internLayer(layer) : undefined;
        const queryMode = mode ?? "overlap";
        const records =
          queryMode === "contained"
            ? arena.queryContainedSpans(queryStart, queryEnd, filterLayerId)
            : arena.queryOverlappingSpans(queryStart, queryEnd, filterLayerId);

        const matches = records.map((r) => ({
          id: r.id,
          layer: idToLayer.get(r.layerId) ?? String(r.layerId),
          kind: idToKind.get(r.kindId) ?? String(r.kindId),
          startOffset: r.startOffset,
          endOffset: r.endOffset,
          parentSpanId: r.parentSpanId,
          text: text.slice(r.startOffset, r.endOffset),
        }));
        const stats = arena.stats();

        return jsonResult({
          matches,
          stats,
        });
      } catch (err: unknown) {
        return errorResult(`query_standoff_spans error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );
}
