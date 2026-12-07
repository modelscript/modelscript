// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { createModelScriptMcpServer } from "../src/factory.js";
import { installSkills, listBundledSkills } from "../src/skills-installer.js";
import type { ServerContext } from "../src/types.js";

interface ToolResponse {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

interface RegisteredToolEntry {
  handler: (args: Record<string, unknown>) => Promise<ToolResponse>;
}

interface RegisteredResourceEntry {
  readCallback: (uri: URL) => Promise<{ contents: Array<{ uri: string; mimeType?: string; text: string }> }>;
}

function getRegisteredTools(server: unknown): Record<string, RegisteredToolEntry> {
  return (server as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;
}

function getRegisteredResources(server: unknown): Record<string, RegisteredResourceEntry> {
  return (server as { _registeredResources: Record<string, RegisteredResourceEntry> })._registeredResources;
}

function parseToolJson<T>(res: ToolResponse, toolName: string): T {
  assert.ok(!res.isError, `${toolName} failed: ${res.content[0]?.text ?? "(empty)"}`);
  const text = res.content[0]?.text;
  assert.ok(text, `${toolName} returned empty output`);
  return JSON.parse(text) as T;
}

function buildMinimalCompressedPdf(pageLines: string[]): string {
  const streamBody = ["BT", "/F1 10 Tf", ...pageLines.map((line) => `(${line}) Tj T*`), "ET"].join("\n");
  const compressed = zlib.deflateSync(Buffer.from(streamBody, "utf8"));
  const header = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n", "latin1");
  const pagesObj = Buffer.from("2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n", "latin1");
  const pageObj = Buffer.from("3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n", "latin1");
  const streamOpen = Buffer.from(`4 0 obj << /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, "latin1");
  const streamClose = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return Buffer.concat([header, pagesObj, pageObj, streamOpen, compressed, streamClose]).toString("base64");
}

const SAMPLE_BUGGY_PCB = `(kicad_pcb (version 20240108) (generator "modelscript-test")
  (general (thickness 1.6))
  (net 0 "")
  (net 1 "VCC_5V")
  (net 2 "GND")
  (net 3 "SDA")
  (net 4 "SCL")
  (net 5 "LED_DRV")
  (footprint "Package_SO:SOIC-8" (layer "F.Cu") (at 20 20)
    (property "Reference" "U1")
    (property "Value" "SENSOR_3V3")
    (property "MPN" "BME280")
    (pad "1" smd rect (at -2 -1.5) (size 1 0.6) (layers "F.Cu") (net 1 "VCC_5V"))
    (pad "2" smd rect (at -2 -0.5) (size 1 0.6) (layers "F.Cu") (net 2 "GND"))
    (pad "3" smd rect (at -2 0.5) (size 1 0.6) (layers "F.Cu") (net 3 "SDA"))
    (pad "4" smd rect (at -2 1.5) (size 1 0.6) (layers "F.Cu") (net 4 "SCL"))
    (pad "5" smd rect (at 2 1.5) (size 1 0.6) (layers "F.Cu") (net 0 ""))
  )
  (footprint "LED_SMD:LED_0603" (layer "F.Cu") (at 35 20)
    (property "Reference" "D1")
    (property "Value" "RED")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 5 "LED_DRV"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "GND"))
  )
)`;

describe("Diode MCP/Harness Parity Roadmap Integration", () => {
  it("filters registered tools cleanly by toolset profile while keeping default backwards-compatible", () => {
    const ecadCtx: ServerContext = { current: null };
    const ecadServer = createModelScriptMcpServer(ecadCtx, { profile: "ecad" });
    const ecadTools = getRegisteredTools(ecadServer);

    assert.ok(ecadTools["ecad_kicad_analyze"]);
    assert.ok(ecadTools["ecad_scan_datasheet_pdf"]);
    assert.ok(ecadTools["ecad_design_review"]);
    assert.ok(ecadTools["ecad_kicad_to_atopile"]);
    assert.ok(ecadTools["ecad_import_zener"]);
    assert.ok(ecadTools["ecad_open_in_ide"]);
    assert.ok(ecadTools["ecad_start_job"]);
    assert.ok(ecadTools["ecad_get_job"]);
    assert.ok(ecadTools["ecad_answer_question"]);
    assert.ok(ecadTools["ecad_cancel_job"]);

    // Non-ECAD domains should be excluded when profile="ecad"
    assert.equal(ecadTools["modelica_load"], undefined);
    assert.equal(ecadTools["olga_simulate"], undefined);
    assert.equal(ecadTools["gensys_lint"], undefined);

    // Default (no profile) registers everything
    const fullCtx: ServerContext = { current: null };
    const fullServer = createModelScriptMcpServer(fullCtx);
    const fullTools = getRegisteredTools(fullServer);
    assert.ok(fullTools["ecad_design_review"]);
    assert.ok(fullTools["modelica_load"]);
    assert.ok(fullTools["olga_simulate"]);
  });

  it("scans compressed PDF datasheets with page/line citations via ecad_scan_datasheet_pdf", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx, { profile: "ecad" });
    const tools = getRegisteredTools(server);

    const pdfBase64 = buildMinimalCompressedPdf([
      "MPN: BME280",
      "Package: SOIC-8",
      "Absolute Maximum Ratings",
      "VDD Supply Voltage: -0.3V to 3.6V",
      "Pin 1 | VCC | Power | 3.3V supply",
      "Pin 2 | GND | Ground | Return",
      "Pin 3 | SDA | I/O | I2C Data",
      "Pin 4 | SCL | Clock | I2C Clock",
      "Pin 5 | NRST | Reset | Active-low reset",
    ]);

    const res = await tools["ecad_scan_datasheet_pdf"]!.handler({ pdfBase64 });
    const scanned = parseToolJson<{
      mpn: string;
      sourceFormat: string;
      pageCount: number;
      pins: Array<{ name: string; citation: { page: number } }>;
      absMaxRatings: Array<{ parameter: string; max?: number; unit: string; citation: { page: number } }>;
    }>(res, "ecad_scan_datasheet_pdf");

    assert.equal(scanned.sourceFormat, "pdf");
    assert.equal(scanned.mpn, "BME280");
    assert.ok(scanned.pins.length >= 5);
    assert.ok(scanned.pins.every((p) => p.citation.page >= 1));
    assert.ok(scanned.absMaxRatings.some((r) => r.max === 3.6 && r.unit === "V"));
  });

  it("runs datasheet-grounded + firmware-aware hardware review via ecad_design_review", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx, { profile: "ecad" });
    const tools = getRegisteredTools(server);

    const res = await tools["ecad_design_review"]!.handler({
      kicadPcb: SAMPLE_BUGGY_PCB,
      datasheetTexts: [
        [
          "MPN: BME280",
          "Package: SOIC-8",
          "VCC Supply Voltage: max 3.6 V",
          "1 | VCC | Power | Supply",
          "2 | GND | Ground | Ground",
          "3 | SDA | I/O | I2C data",
          "4 | SCL | Clock | I2C clock",
          "5 | NRST | Reset | Active-low reset",
        ].join("\n"),
      ],
      firmwareSource: "#define UNUSED_PIN PB12\nvoid setup() { pinMode(PB12, OUTPUT); }",
    });

    const report = parseToolJson<{
      passed: boolean;
      score: number;
      findings: Array<{ rule: string; severity: string }>;
    }>(res, "ecad_design_review");

    assert.equal(report.passed, false);
    assert.ok(report.score < 100);
    const rules = new Set(report.findings.map((f) => f.rule));
    assert.ok(rules.has("REV004"), "Expected abs-max rail violation REV004");
    assert.ok(rules.has("REV005"), "Expected floating reset pin REV005");
    assert.ok(rules.has("REV006"), "Expected missing I2C pull-up REV006");
    assert.ok(rules.has("REV008"), "Expected firmware pin mismatch REV008");
  });

  it("reverse-imports KiCad and Diode Zener sources into Atopile with loss reports", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx, { profile: "ecad" });
    const tools = getRegisteredTools(server);

    const kicadRes = parseToolJson<{
      atopileSource: string;
      componentCount: number;
      netCount: number;
      lossReport: { fidelityScore: number; losses: unknown[] };
    }>(
      await tools["ecad_kicad_to_atopile"]!.handler({ kicadPcb: SAMPLE_BUGGY_PCB, moduleName: "SensorBoard" }),
      "ecad_kicad_to_atopile",
    );
    assert.ok(kicadRes.atopileSource.includes("module SensorBoard:"));
    assert.equal(kicadRes.componentCount, 2);
    assert.ok(kicadRes.netCount >= 4);

    const zenerRes = parseToolJson<{
      atopileSource: string;
      componentCount: number;
      lossReport: { losses: Array<{ category: string }> };
    }>(
      await tools["ecad_import_zener"]!.handler({
        moduleName: "Divider",
        zenerSource: [
          'vcc = Power("3V3")',
          'gnd = Ground("GND")',
          'out = Net("OUT")',
          'Resistor(name="R1", value="10k", P1=vcc, P2=out)',
          'Resistor(name="R2", value="10k", P1=out, P2=gnd)',
        ].join("\n"),
      }),
      "ecad_import_zener",
    );
    assert.ok(zenerRes.atopileSource.includes("module Divider:"));
    assert.equal(zenerRes.componentCount, 2);
  });

  it("supports async HITL job lifecycle (needs_input -> answer_question -> completed) and cancel", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx, { profile: "ecad" });
    const tools = getRegisteredTools(server);

    const started = parseToolJson<{
      jobId: string;
      status: string;
      pendingQuestions: Array<{ id: string }>;
    }>(
      await tools["ecad_start_job"]!.handler({
        kind: "synthesize",
        interactive: true,
        params: {
          prompt: "Small 3.3V USB-C indicator board with status LED",
          boardName: "UsbStatus",
          includeEnclosure: false,
          includeQuote: false,
        },
      }),
      "ecad_start_job",
    );
    assert.equal(started.status, "needs_input");
    assert.ok(started.pendingQuestions.length >= 2);

    const resumed = parseToolJson<{ jobId: string; status: string }>(
      await tools["ecad_answer_question"]!.handler({
        jobId: started.jobId,
        answers: { layers: "2", vendor: "jlcpcb" },
      }),
      "ecad_answer_question",
    );
    assert.ok(resumed.status === "running" || resumed.status === "completed");

    let finalJob = parseToolJson<{ status: string; result?: { boardName?: string } }>(
      await tools["ecad_get_job"]!.handler({ jobId: started.jobId }),
      "ecad_get_job",
    );
    for (let i = 0; i < 40 && (finalJob.status === "running" || finalJob.status === "queued"); i++) {
      await new Promise((r) => setTimeout(r, 50));
      finalJob = parseToolJson<{ status: string; result?: { boardName?: string } }>(
        await tools["ecad_get_job"]!.handler({ jobId: started.jobId }),
        "ecad_get_job",
      );
    }
    assert.equal(finalJob.status, "completed");
    assert.equal(finalJob.result?.boardName, "UsbStatus");

    // Cancel path
    const toCancel = parseToolJson<{ jobId: string; status: string }>(
      await tools["ecad_start_job"]!.handler({
        kind: "synthesize",
        interactive: true,
        params: { prompt: "Cancel me" },
      }),
      "ecad_start_job(cancel)",
    );
    assert.equal(toCancel.status, "needs_input");
    const cancelled = parseToolJson<{ status: string }>(
      await tools["ecad_cancel_job"]!.handler({ jobId: toCancel.jobId }),
      "ecad_cancel_job",
    );
    assert.equal(cancelled.status, "cancelled");
  });

  it("exposes ecad://boards resources and IDE handoff via ecad_open_in_ide", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx, { profile: "ecad" });
    const tools = getRegisteredTools(server);
    const resources = getRegisteredResources(server);

    const ideRes = parseToolJson<{ boardId: string; editorUrl: string; resources: string[] }>(
      await tools["ecad_open_in_ide"]!.handler({
        kicadPcb: SAMPLE_BUGGY_PCB,
        boardId: "sensor-rev1",
        boardName: "SensorRev1",
      }),
      "ecad_open_in_ide",
    );
    assert.equal(ideRes.boardId, "sensor-rev1");
    assert.ok(ideRes.editorUrl.includes("sensor-rev1"));

    const boardsRaw = await resources["ecad://boards"]!.readCallback(new URL("ecad://boards"));
    const boards = JSON.parse(boardsRaw.contents[0]!.text) as Array<{ id: string }>;
    assert.ok(boards.some((b) => b.id === "sensor-rev1"));

    const netlistRaw = await resources["ecad://boards/{id}/netlist"]!.readCallback(
      new URL("ecad://boards/sensor-rev1/netlist"),
    );
    const netlist = JSON.parse(netlistRaw.contents[0]!.text) as { netCount: number };
    assert.ok(netlist.netCount >= 4);

    const bomRaw = await resources["ecad://boards/{id}/bom"]!.readCallback(new URL("ecad://boards/sensor-rev1/bom"));
    const bom = JSON.parse(bomRaw.contents[0]!.text) as { componentCount: number };
    assert.equal(bom.componentCount, 2);

    const drcRaw = await resources["ecad://boards/{id}/drc"]!.readCallback(new URL("ecad://boards/sensor-rev1/drc"));
    const drc = JSON.parse(drcRaw.contents[0]!.text) as { boardId: string; drc: { totalChecks: number } };
    assert.equal(drc.boardId, "sensor-rev1");
    assert.ok(typeof drc.drc.totalChecks === "number");
  });

  it("lists and installs modular ECAD skills into target directories", () => {
    const skills = listBundledSkills();
    const names = new Set(skills.map((s) => s.name));
    assert.ok(names.has("ecad-pcb"));
    assert.ok(names.has("atopile-language"));
    assert.ok(names.has("zener-language"));
    assert.ok(names.has("ecad-datasheet-reader"));
    assert.ok(names.has("ecad-spice-testbench"));
    assert.ok(names.has("ecad-design-review"));
    assert.ok(names.has("ecad-layout-tapeout"));

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "msx-skills-test-"));
    try {
      const res = installSkills({
        target: "claude",
        projectDir: tmpRoot,
        skills: ["ecad-design-review", "ecad-datasheet-reader"],
      });
      assert.deepEqual(res.installed, ["ecad-design-review", "ecad-datasheet-reader"]);
      assert.ok(fs.existsSync(path.join(tmpRoot, ".claude", "skills", "ecad-design-review", "SKILL.md")));
      assert.ok(fs.existsSync(path.join(tmpRoot, ".claude", "skills", "ecad-datasheet-reader", "SKILL.md")));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("elaborates and compiles parameterized Zener (.zen) designs via ecad_zener_analyze and ecad_zener_to_pcb", async () => {
    const ctx: ServerContext = { current: null };
    const server = createModelScriptMcpServer(ctx, { profile: "ecad" });
    const tools = getRegisteredTools(server);
    const resources = getRegisteredResources(server);

    const zenerCode = [
      'load("@stdlib/generics/Resistor.zen", "Resistor")',
      'load("@stdlib/generics/Led.zen", "Led")',
      'vcc = Power("3V3", voltage="3.3V")',
      'gnd = Ground("GND")',
      "for i in range(2):",
      '    anode = Net("LED_A_{}".format(i))',
      '    Resistor(name="R{}".format(i), value="1k", package="0603", P1=vcc, P2=anode)',
      '    Led(name="D{}".format(i), value="RED", package="0603", A=anode, K=gnd)',
    ].join("\n");

    const analyzed = parseToolJson<{
      componentCount: number;
      netCount: number;
      dae: { loweredComponentCount: number; equationCount: number };
    }>(
      await tools["ecad_zener_analyze"]!.handler({ zenerSource: zenerCode, moduleName: "DualLed" }),
      "ecad_zener_analyze",
    );
    assert.equal(analyzed.componentCount, 4);
    assert.equal(analyzed.netCount, 4);
    assert.equal(analyzed.dae.loweredComponentCount, 2);
    assert.ok(analyzed.dae.equationCount >= 4);

    const pcb = parseToolJson<{
      boardId: string;
      kicadSexpr: string;
      componentCount: number;
      traceCount: number;
    }>(
      await tools["ecad_zener_to_pcb"]!.handler({ zenerSource: zenerCode, moduleName: "DualLed", seed: 7 }),
      "ecad_zener_to_pcb",
    );
    assert.equal(pcb.componentCount, 4);
    assert.ok(pcb.traceCount > 0);
    assert.ok(pcb.kicadSexpr.includes("(kicad_pcb"));

    const boardsRaw = await resources["ecad://boards"]!.readCallback(new URL("ecad://boards"));
    const boards = JSON.parse(boardsRaw.contents[0]!.text) as Array<{ id: string }>;
    assert.ok(boards.some((b) => b.id === pcb.boardId));
  });
});
