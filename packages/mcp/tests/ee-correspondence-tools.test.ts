// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { registerOntologyTggRtmTools } from "../src/tools/ontology-tgg-rtm-tools.js";

type ToolHandler = (input: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean | undefined;
}>;

function createMockMcpServer() {
  const tools = new Map<string, ToolHandler>();
  const mockServer = {
    tool(name: string, _desc: string, _schema: unknown, handler: ToolHandler) {
      tools.set(name, handler);
    },
  };
  return { mockServer, tools };
}

test("MCP trace_ee_signal and query_ee_impact tools trace cross-language E/E digital thread", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const exampleDir = path.resolve(repoRoot, "packages/examples/ev-bms-ee-thread");
  const { mockServer, tools } = createMockMcpServer();

  registerOntologyTggRtmTools(mockServer as never, { workspaceRoot: repoRoot, current: null } as never);

  const traceTool = tools.get("trace_ee_signal");
  const impactTool = tools.get("query_ee_impact");
  assert.ok(traceTool, "Expected trace_ee_signal MCP tool to be registered");
  assert.ok(impactTool, "Expected query_ee_impact MCP tool to be registered");

  const traceRes = await traceTool!({
    symbol: "BMS_CellTemp",
    workspaceDir: exampleDir,
    format: "mermaid",
  });
  assert.ok(!traceRes.isError);
  const tracePayload = JSON.parse(traceRes.content[0]!.text) as {
    symbol: string;
    fileCount: number;
    chainCount: number;
    chains: Array<{ languages: string[] }>;
    diagnostics: Array<{ code: string }>;
    mermaid?: string | undefined;
  };
  assert.equal(tracePayload.symbol, "BMS_CellTemp");
  assert.ok(tracePayload.fileCount >= 7);
  assert.ok(tracePayload.chainCount >= 1);
  assert.ok(tracePayload.mermaid?.includes("flowchart LR"));
  assert.ok(tracePayload.diagnostics.some((d) => d.code === "EE001"));
  const langs = new Set(tracePayload.chains.flatMap((c) => c.languages));
  assert.ok(langs.has("a2l"));
  assert.ok(langs.has("c"));
  assert.ok(langs.has("can-dbc"));

  const impactRes = await impactTool!({
    target: "J1",
    workspaceDir: exampleDir,
  });
  assert.ok(!impactRes.isError);
  const impactPayload = JSON.parse(impactRes.content[0]!.text) as {
    impactedLanguages: string[];
    affectedDiagnostics: Array<{ code: string }>;
  };
  assert.ok(impactPayload.impactedLanguages.includes("kicad"));
  assert.ok(impactPayload.impactedLanguages.includes("wireviz"));
  assert.ok(impactPayload.affectedDiagnostics.some((d) => d.code === "EE002"));
});
