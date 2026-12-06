// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerHumanitiesTools } from "../src/tools/humanities-tools.js";
import type { ServerContext } from "../src/types.js";

interface ToolResponse {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function createMockMcpServer(): {
  server: McpServer;
  tools: Map<string, ToolHandler>;
} {
  const tools = new Map<string, ToolHandler>();
  const server = {
    tool(name: string, _description: string, _schema: unknown, handler: ToolHandler) {
      tools.set(name, handler);
      return { name };
    },
  } as unknown as McpServer;
  return { server, tools };
}

function parseToolJson<T>(res: ToolResponse, toolName: string): T {
  assert.ok(!res.isError, `${toolName} returned an error: ${res.content[0]?.text ?? "(empty)"}`);
  const text = res.content[0]?.text;
  assert.ok(text, `${toolName} returned empty text content`);
  return JSON.parse(text) as T;
}

const EXPECTED_HUMANITIES_TOOLS = [
  "verify_chronology",
  "verify_harris_matrix",
  "verify_stemma_apparatus",
  "verify_music_counterpoint",
  "query_standoff_spans",
] as const;

describe("MCP Digital Humanities Verification Tools", () => {
  const { server, tools } = createMockMcpServer();
  registerHumanitiesTools(server, { current: null } as ServerContext);

  it("registers all 5 humanities MCP tools", () => {
    for (const name of EXPECTED_HUMANITIES_TOOLS) {
      assert.ok(tools.has(name), `Missing humanities MCP tool: ${name}`);
    }
  });

  // ── 1. verify_chronology ─────────────────────────────────────────────
  it("verify_chronology returns SAT for consistent EDTF intervals and Allen relations", async () => {
    const handler = tools.get("verify_chronology");
    assert.ok(handler);
    const res = await handler({
      entities: [
        { id: "dante", edtf: "1265/1321" },
        { id: "petrarch", edtf: "1304/1374" },
        { id: "renaissance_print", minYear: 1450, maxYear: 1520 },
      ],
      relations: [
        { kind: "before", a: "dante", b: "renaissance_print" },
        { kind: "withinLifespan", a: "petrarch", b: "petrarch" },
      ],
    });
    const data = parseToolJson<{
      isSat: boolean;
      intervals: Record<string, unknown>;
      conflict: unknown;
    }>(res, "verify_chronology");
    assert.equal(data.isSat, true);
    assert.equal(data.conflict, null);
    assert.ok(data.intervals && typeof data.intervals === "object");
  });

  it("verify_chronology returns UNSAT with conflict for contradictory temporal ordering", async () => {
    const handler = tools.get("verify_chronology");
    assert.ok(handler);
    const res = await handler({
      entities: [
        { id: "late_event", minYear: 1600, maxYear: 1650 },
        { id: "early_event", minYear: 1400, maxYear: 1500 },
      ],
      relations: [{ kind: "before", a: "late_event", b: "early_event" }],
    });
    const data = parseToolJson<{
      isSat: boolean;
      intervals: Record<string, unknown>;
      conflict: { explanation?: string } | null;
    }>(res, "verify_chronology");
    assert.equal(data.isSat, false);
    assert.ok(data.conflict !== null);
  });

  // ── 2. verify_harris_matrix ──────────────────────────────────────────
  it("verify_harris_matrix returns SAT and transitive reduction for valid stratigraphic DAG", async () => {
    const handler = tools.get("verify_harris_matrix");
    assert.ok(handler);
    const res = await handler({
      units: [
        { id: "topsoil", minYear: 1900, maxYear: 2020 },
        { id: "medieval_fill", minYear: 1100, maxYear: 1400 },
        { id: "roman_floor", minYear: 100, maxYear: 400 },
      ],
      edges: [
        { kind: "above", upper: "topsoil", lower: "medieval_fill" },
        { kind: "above", upper: "medieval_fill", lower: "roman_floor" },
        { kind: "above", upper: "topsoil", lower: "roman_floor" },
      ],
    });
    const data = parseToolJson<{
      isSat: boolean;
      reducedEdges: Array<{ kind?: string; upper: string; lower: string }>;
      conflict: unknown;
    }>(res, "verify_harris_matrix");
    assert.equal(data.isSat, true);
    assert.equal(data.conflict, null);
    assert.ok(Array.isArray(data.reducedEdges));
    assert.equal(data.reducedEdges.length, 2);
  });

  it("verify_harris_matrix returns UNSAT for cyclic stratigraphic relations", async () => {
    const handler = tools.get("verify_harris_matrix");
    assert.ok(handler);
    const res = await handler({
      units: [{ id: "u1" }, { id: "u2" }],
      edges: [
        { kind: "above", upper: "u1", lower: "u2" },
        { kind: "cuts", upper: "u2", lower: "u1" },
      ],
    });
    const data = parseToolJson<{
      isSat: boolean;
      reducedEdges: unknown[];
      conflict: { explanation?: string } | null;
    }>(res, "verify_harris_matrix");
    assert.equal(data.isSat, false);
    assert.ok(data.conflict !== null);
  });

  // ── 3. verify_stemma_apparatus ───────────────────────────────────────
  it("verify_stemma_apparatus returns SAT for acyclic tree stemma and valid apparatus spans", async () => {
    const handler = tools.get("verify_stemma_apparatus");
    assert.ok(handler);
    const res = await handler({
      witnesses: ["Omega", "A", "B"],
      stemmaEdges: [
        { parent: "Omega", child: "A" },
        { parent: "Omega", child: "B" },
      ],
      apparatusRefs: [
        { appId: "app1", siglum: "A", startOffset: 0, endOffset: 12, textLength: 50 },
        { appId: "app1", siglum: "B", startOffset: 2, endOffset: 10, textLength: 48 },
      ],
    });
    const data = parseToolJson<{
      isSat: boolean;
      contaminatedWitnesses: string[];
      conflict: unknown;
    }>(res, "verify_stemma_apparatus");
    assert.equal(data.isSat, true);
    assert.deepEqual(data.contaminatedWitnesses, []);
    assert.equal(data.conflict, null);
  });

  it("verify_stemma_apparatus returns UNSAT for stemma cycle or out-of-bounds apparatus span", async () => {
    const handler = tools.get("verify_stemma_apparatus");
    assert.ok(handler);
    const res = await handler({
      witnesses: ["A", "B", "C"],
      stemmaEdges: [
        { parent: "A", child: "B" },
        { parent: "B", child: "A" },
        { parent: "A", child: "C" },
        { parent: "B", child: "C" },
      ],
      apparatusRefs: [{ appId: "app_bad", siglum: "A", startOffset: 10, endOffset: 80, textLength: 50 }],
    });
    const data = parseToolJson<{
      isSat: boolean;
      contaminatedWitnesses: string[];
      conflict: { explanation?: string } | null;
    }>(res, "verify_stemma_apparatus");
    assert.equal(data.isSat, false);
    assert.ok(data.conflict !== null);
    assert.ok(data.contaminatedWitnesses.includes("C"));
  });

  // ── 4. verify_music_counterpoint ─────────────────────────────────────
  it("verify_music_counterpoint returns SAT for valid meter and contrary-motion counterpoint", async () => {
    const handler = tools.get("verify_music_counterpoint");
    assert.ok(handler);
    const res = await handler({
      measures: [
        {
          id: "m1",
          timeSigNum: 4,
          timeSigDen: 4,
          noteDurations: [
            [1, 2],
            [1, 4],
            [1, 4],
          ],
        },
      ],
      voiceSteps: [
        {
          measureId: "m1",
          voiceA: "soprano",
          voiceB: "bass",
          prevPitchA: 67,
          prevPitchB: 60,
          currPitchA: 65,
          currPitchB: 62,
        },
      ],
    });
    const data = parseToolJson<{ isSat: boolean; conflict: unknown }>(res, "verify_music_counterpoint");
    assert.equal(data.isSat, true);
    assert.equal(data.conflict, null);
  });

  it("verify_music_counterpoint returns UNSAT for parallel fifths or malformed measure sum", async () => {
    const handler = tools.get("verify_music_counterpoint");
    assert.ok(handler);
    const res = await handler({
      measures: [
        {
          id: "m1",
          timeSigNum: 4,
          timeSigDen: 4,
          noteDurations: [
            [1, 2],
            [1, 4],
          ],
        },
      ],
      voiceSteps: [
        {
          measureId: "m1",
          voiceA: "soprano",
          voiceB: "bass",
          prevPitchA: 67,
          prevPitchB: 60,
          currPitchA: 69,
          currPitchB: 62,
        },
      ],
    });
    const data = parseToolJson<{ isSat: boolean; conflict: { explanation?: string } | null }>(
      res,
      "verify_music_counterpoint",
    );
    assert.equal(data.isSat, false);
    assert.ok(data.conflict !== null);
  });

  // ── 5. query_standoff_spans ──────────────────────────────────────────
  it("query_standoff_spans indexes standoff layers and returns matching spans and stats", async () => {
    const handler = tools.get("query_standoff_spans");
    assert.ok(handler);
    const text = "Arma virumque cano, Troiae qui primus ab oris";
    const res = await handler({
      text,
      spans: [
        { layer: "tei", kind: "line", startOffset: 0, endOffset: text.length },
        { layer: "ner", kind: "place", startOffset: 20, endOffset: 26, parentIdx: 0 },
        { layer: "syntax", kind: "noun", startOffset: 0, endOffset: 4, parentIdx: 0 },
      ],
      queryStart: 18,
      queryEnd: 30,
      layer: "ner",
      mode: "overlap",
    });
    const data = parseToolJson<{
      matches: Array<{ layer: string; kind: string; startOffset: number; endOffset: number }>;
      stats: Record<string, unknown>;
    }>(res, "query_standoff_spans");
    assert.equal(data.matches.length, 1);
    assert.equal(data.matches[0]?.kind, "place");
    assert.ok(data.stats && typeof data.stats === "object");
  });

  it("query_standoff_spans returns empty matches for non-overlapping query and flags invalid bounds", async () => {
    const handler = tools.get("query_standoff_spans");
    assert.ok(handler);
    const text = "Arma virumque cano";

    const emptyRes = await handler({
      text,
      spans: [{ layer: "syntax", kind: "noun", startOffset: 0, endOffset: 4 }],
      queryStart: 0,
      queryEnd: 3,
      mode: "contained",
    });
    const emptyData = parseToolJson<{ matches: unknown[]; stats: Record<string, unknown> }>(
      emptyRes,
      "query_standoff_spans",
    );
    assert.equal(emptyData.matches.length, 0);

    const invalidRes = await handler({
      text,
      spans: [{ layer: "syntax", kind: "noun", startOffset: 10, endOffset: 999 }],
      queryStart: 0,
      queryEnd: 10,
    });
    assert.equal(invalidRes.isError, true);
  });
});
