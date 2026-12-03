// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

describe("MCP Tools: sysml2_eval, sysml2_verify, sysml2_query", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (
    server as unknown as {
      _registeredTools: Record<
        string,
        { handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> }
      >;
    }
  )._registeredTools;

  const sampleModel = `
    package McpVerifyDemo {
      private import ScalarValues::*;
      private import ISQ::*;
      private import SI::*;

      part def Wheel {
        attribute mass : MassValue[1] = 10 [kg];
      }
      part def Vehicle {
        part wheels : Wheel[4];
        attribute totalMass : MassValue[1] = sum(wheels.mass);
        attribute third : Real[1] = 1 / 3;
        attribute len : LengthValue[1];
        assert constraint lenRange { len >= 500 [mm] and len <= 2 [m] }
      }
    }
  `;

  it("evaluates exact rationals and provenance via sysml2_eval", async () => {
    const tool = tools["sysml2_eval"];
    assert.ok(tool, "Expected sysml2_eval to be registered");

    const res = await tool.handler({
      source: sampleModel,
      targets: ["McpVerifyDemo::Vehicle::third", "McpVerifyDemo::Vehicle::totalMass"],
      numberFormat: "parens",
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      count: number;
      results: Array<{ name: string; value: string; kind: string; dependencies: unknown[] }>;
    };
    assert.strictEqual(data.count, 2);
    assert.strictEqual(data.results[0]?.value, "0.(3)");
    assert.strictEqual(data.results[1]?.kind, "quantity");
    assert.ok(data.results[1]!.dependencies.length >= 1);
  });

  it("verifies constraints with ranges, solving, and as-written units via sysml2_verify", async () => {
    const tool = tools["sysml2_verify"];
    assert.ok(tool, "Expected sysml2_verify to be registered");

    const res = await tool.handler({
      source: sampleModel,
      ranges: true,
      solve: true,
      valueUnits: "as-written",
      backend: "in-process",
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      satisfiedCount: number;
      violatedCount: number;
      narrowedRanges: Record<string, string>;
    };
    assert.strictEqual(data.satisfiedCount, 1);
    assert.strictEqual(data.violatedCount, 0);
    assert.strictEqual(data.narrowedRanges["len"], "[500, 2000] [mm]");
  });

  it("evaluates ownedFeature / select / istype queries via sysml2_query", async () => {
    const tool = tools["sysml2_query"];
    assert.ok(tool, "Expected sysml2_query to be registered");

    const res = await tool.handler({
      expr: "ownedFeature(McpVerifyDemo::Vehicle)->select { in p; p istype McpVerifyDemo::Wheel }",
      source: sampleModel,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      kind: string;
      value: string;
    };
    assert.strictEqual(data.kind, "sequence");
    assert.ok(data.value.includes("McpVerifyDemo::Wheel"));
  });
});
