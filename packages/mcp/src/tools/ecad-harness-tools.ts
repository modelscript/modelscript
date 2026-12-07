// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import fs from "node:fs";
import { z } from "zod";
import { McpJobManager, type McpJobQuestion } from "../jobs.js";
import { upsertEcadBoardSession } from "../resources.js";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { jsonToolResult, resolveWorkspacePath } from "./shared.js";

function ensureJobManager(ctx: ServerContext): McpJobManager {
  if (!ctx.jobManager) {
    ctx.jobManager = new McpJobManager();
  }
  return ctx.jobManager;
}

/**
 * Registers Diode-parity ECAD agent harness tools on the provided MCP server:
 * PDF datasheet scanning with citations, datasheet-grounded hardware design review,
 * KiCad-to-Atopile & Zener reverse import, IDE/canvas handoff, and async HITL jobs.
 */
export function registerEcadHarnessTools(server: McpServer, ctx: ServerContext): void {
  server.tool(
    "ecad_scan_datasheet_pdf",
    "Extract MPN, package, supply voltage, pin table, absolute maximum ratings, and power-sequencing notes with page/line citations from a PDF datasheet (base64 or workspace path) or raw text.",
    {
      pdfBase64: z.string().optional().describe("Base64-encoded PDF datasheet bytes"),
      pdfPath: z.string().optional().describe("Workspace-relative or allowed path to a PDF datasheet"),
      datasheetText: z.string().optional().describe("Fallback raw datasheet text (supports \\f page breaks)"),
    },
    withSandbox(
      "ecad_scan_datasheet_pdf",
      async (args: {
        pdfBase64?: string | undefined;
        pdfPath?: string | undefined;
        datasheetText?: string | undefined;
      }) => {
        const { scanDatasheetPdf } = await import("@modelscript/kicad");
        let pdfBytes: Buffer | undefined;
        if (args.pdfPath) {
          const resolved = resolveWorkspacePath(args.pdfPath);
          if (!resolved || !fs.existsSync(resolved)) {
            throw new Error(`Datasheet PDF not found in workspace: '${args.pdfPath}'.`);
          }
          pdfBytes = fs.readFileSync(resolved);
        }
        if (!pdfBytes && !args.pdfBase64 && !args.datasheetText) {
          throw new Error("Provide at least one of 'pdfBase64', 'pdfPath', or 'datasheetText'.");
        }
        const scanned = scanDatasheetPdf({
          ...(pdfBytes !== undefined ? { pdfBytes } : {}),
          ...(args.pdfBase64 !== undefined ? { pdfBase64: args.pdfBase64 } : {}),
          ...(args.datasheetText !== undefined ? { datasheetText: args.datasheetText } : {}),
        });
        return jsonToolResult(scanned as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_design_review",
    "Run a unified datasheet-grounded and firmware-aware hardware design review on a KiCad PCB/schematic, flagging ERC errors, abs-max rail violations, floating reset/boot pins, missing I2C pull-ups, polarity swaps, and MCU pin-mux mismatches with concrete fix proposals.",
    {
      kicadPcb: z.string().describe("KiCad .kicad_pcb S-expression source"),
      kicadSch: z.string().optional().describe("Optional KiCad .kicad_sch S-expression source"),
      datasheetTexts: z.array(z.string()).optional().describe("Optional raw IC datasheet texts"),
      datasheetPdfsBase64: z.array(z.string()).optional().describe("Optional base64-encoded PDF datasheets"),
      firmwareSource: z.string().optional().describe("Optional C/Arduino/HAL firmware source for pin-mux checks"),
      firmwarePinMap: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional explicit firmware pin/net map (e.g. { 'PB6': 'I2C1_SCL' })"),
      supplyRailVoltages: z
        .record(z.string(), z.number())
        .optional()
        .describe("Optional explicit supply rail voltages in Volts (e.g. { 'VCC_5V': 5.0 })"),
    },
    withSandbox(
      "ecad_design_review",
      async (args: {
        kicadPcb: string;
        kicadSch?: string | undefined;
        datasheetTexts?: string[] | undefined;
        datasheetPdfsBase64?: string[] | undefined;
        firmwareSource?: string | undefined;
        firmwarePinMap?: Record<string, string> | undefined;
        supplyRailVoltages?: Record<string, number> | undefined;
      }) => {
        const { runHardwareDesignReview } = await import("@modelscript/kicad");
        const report = runHardwareDesignReview({
          kicadPcb: args.kicadPcb,
          ...(args.kicadSch !== undefined ? { kicadSch: args.kicadSch } : {}),
          ...(args.datasheetTexts !== undefined ? { datasheetTexts: args.datasheetTexts } : {}),
          ...(args.datasheetPdfsBase64 !== undefined ? { datasheetPdfsBase64: args.datasheetPdfsBase64 } : {}),
          ...(args.firmwareSource !== undefined ? { firmwareSource: args.firmwareSource } : {}),
          ...(args.firmwarePinMap !== undefined ? { firmwarePinMap: args.firmwarePinMap } : {}),
          ...(args.supplyRailVoltages !== undefined ? { supplyRailVoltages: args.supplyRailVoltages } : {}),
        });
        return jsonToolResult(report as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_to_atopile",
    "Reverse-import a KiCad .kicad_pcb S-expression into code-first Atopile (.ato) source with an explicit translation-loss and fidelity report.",
    {
      kicadPcb: z.string().describe("KiCad .kicad_pcb S-expression source"),
      moduleName: z.string().optional().describe("Optional target Atopile module name"),
    },
    withSandbox(
      "ecad_kicad_to_atopile",
      async (args: { kicadPcb: string; moduleName?: string | undefined }) => {
        const { kicadToAtopile } = await import("@modelscript/atopile");
        const result = kicadToAtopile(args.kicadPcb, {
          ...(args.moduleName !== undefined ? { moduleName: args.moduleName } : {}),
        });
        return jsonToolResult(result as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_import_zener",
    "Translate a Diode Zener (.zen Starlark) circuit description into canonical Atopile (.ato) source with an explicit translation-loss report for unsupported Starlark constructs.",
    {
      zenerSource: z.string().describe("Diode Zener (.zen) Starlark source code"),
      moduleName: z.string().optional().describe("Optional target Atopile module name"),
    },
    withSandbox(
      "ecad_import_zener",
      async (args: { zenerSource: string; moduleName?: string | undefined }) => {
        const { zenerToAtopile } = await import("@modelscript/atopile");
        const result = zenerToAtopile(args.zenerSource, {
          ...(args.moduleName !== undefined ? { moduleName: args.moduleName } : {}),
        });
        return jsonToolResult(result as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_zener_analyze",
    "Elaborate a Diode Zener (.zen Starlark) hardware design inside a bounded sandbox (resolving loops, conditionals, functions, @stdlib generics, io/config, and submodules), run design checks & lints, and report MNA DAE balance.",
    {
      zenerSource: z.string().describe("Diode Zener (.zen) Starlark source code"),
      moduleName: z.string().optional().describe("Optional root module name"),
      files: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional virtual workspace files for load()/Module() resolution (path -> source)"),
      configs: z.record(z.string(), z.unknown()).optional().describe("Optional config() override map"),
    },
    withSandbox(
      "ecad_zener_analyze",
      async (args: {
        zenerSource: string;
        moduleName?: string | undefined;
        files?: Record<string, string> | undefined;
        configs?: Record<string, unknown> | undefined;
      }) => {
        const { evaluateZener, lintZener, lowerZenerToDAE } = await import("@modelscript/zener");
        const evalOpts = {
          ...(args.moduleName !== undefined ? { moduleName: args.moduleName } : {}),
          ...(args.files !== undefined ? { files: args.files } : {}),
          ...(args.configs !== undefined ? { configs: args.configs } : {}),
        };
        const elaborated = evaluateZener(args.zenerSource, evalOpts);
        const diagnostics = lintZener(args.zenerSource, evalOpts);
        const dae = lowerZenerToDAE(args.zenerSource, evalOpts);
        return jsonToolResult({
          moduleName: elaborated.moduleName,
          componentCount: elaborated.components.length,
          netCount: elaborated.nets.length,
          components: elaborated.components,
          nets: elaborated.nets,
          bom: elaborated.bom,
          ios: elaborated.ios,
          configs: elaborated.configs,
          checks: elaborated.checks,
          diagnostics,
          stepsExecuted: elaborated.stepsExecuted,
          dae: {
            groundNet: dae.groundNet,
            nodeCount: dae.nodeCount,
            loweredComponentCount: dae.loweredComponentCount,
            variableCount: dae.arena.varCount,
            equationCount: dae.arena.eqCount,
          },
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_zener_to_pcb",
    "Compile a Diode Zener (.zen Starlark) circuit—including dynamic loops, conditionals, and @stdlib components—directly into a placed, autorouted, DRC-verified KiCad .kicad_pcb board.",
    {
      zenerSource: z.string().describe("Diode Zener (.zen) Starlark source code"),
      moduleName: z.string().optional().describe("Optional root module name"),
      files: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional virtual workspace files for load()/Module() resolution"),
      configs: z.record(z.string(), z.unknown()).optional().describe("Optional config() override map"),
      boardWidthMm: z.number().optional().describe("Target PCB width in mm"),
      boardHeightMm: z.number().optional().describe("Target PCB height in mm"),
      autoroute: z.boolean().optional().describe("Run multi-layer autorouter after placement (default: true)"),
      clearanceMm: z.number().optional().describe("Routing/placement copper clearance in mm"),
      seed: z.number().optional().describe("Deterministic placement seed"),
    },
    withSandbox(
      "ecad_zener_to_pcb",
      async (args: {
        zenerSource: string;
        moduleName?: string | undefined;
        files?: Record<string, string> | undefined;
        configs?: Record<string, unknown> | undefined;
        boardWidthMm?: number | undefined;
        boardHeightMm?: number | undefined;
        autoroute?: boolean | undefined;
        clearanceMm?: number | undefined;
        seed?: number | undefined;
      }) => {
        const [{ compileZenerToPcb }, { exportToKiCadPcb }] = await Promise.all([
          import("@modelscript/zener"),
          import("@modelscript/kicad"),
        ]);
        const compiled = compileZenerToPcb(args.zenerSource, {
          ...(args.moduleName !== undefined ? { moduleName: args.moduleName } : {}),
          ...(args.files !== undefined ? { files: args.files } : {}),
          ...(args.configs !== undefined ? { configs: args.configs } : {}),
          ...(args.boardWidthMm !== undefined ? { boardWidthMm: args.boardWidthMm } : {}),
          ...(args.boardHeightMm !== undefined ? { boardHeightMm: args.boardHeightMm } : {}),
          ...(args.autoroute !== undefined ? { autoroute: args.autoroute } : {}),
          ...(args.clearanceMm !== undefined ? { clearanceMm: args.clearanceMm } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
        });
        const kicadSexpr = exportToKiCadPcb(compiled.layout);
        const drcSummary = {
          passed: compiled.drcReport.violations.length === 0,
          totalChecks: compiled.drcReport.totalChecks,
          violationCount: compiled.drcReport.violations.length,
        };
        const session = upsertEcadBoardSession(ctx, {
          name: compiled.elaboration.moduleName,
          kicadPcb: kicadSexpr,
          drcSummary,
        });
        return jsonToolResult({
          boardId: session.id,
          kicadSexpr,
          moduleName: compiled.elaboration.moduleName,
          componentCount: compiled.layout.netlist.components.length,
          netCount: compiled.layout.netlist.nets.length,
          padCount: compiled.layout.pads.length,
          traceCount: compiled.layout.traces.length,
          viaCount: compiled.layout.vias.length,
          placementReport: {
            initialHpwlMm: compiled.placementReport.initialHpwlMm,
            finalHpwlMm: compiled.placementReport.finalHpwlMm,
            overlapCount: compiled.placementReport.overlapCount,
          },
          ...(compiled.routeReport !== undefined ? { routeReport: compiled.routeReport } : {}),
          drcReport: drcSummary,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_open_in_ide",
    "Register or update a KiCad board in the active MCP session for ecad://* resource inspection and return ModelScript Web IDE and Spatial Canvas URLs.",
    {
      kicadPcb: z.string().describe("KiCad .kicad_pcb S-expression source"),
      kicadSch: z.string().optional().describe("Optional KiCad .kicad_sch S-expression source"),
      boardId: z.string().optional().describe("Optional stable board session identifier"),
      boardName: z.string().optional().describe("Optional board display name"),
      baseUrl: z.string().optional().describe("Optional ModelScript IDE base URL (default: 'https://modelscript.org')"),
    },
    withSandbox(
      "ecad_open_in_ide",
      async (args: {
        kicadPcb: string;
        kicadSch?: string | undefined;
        boardId?: string | undefined;
        boardName?: string | undefined;
        baseUrl?: string | undefined;
      }) => {
        const session = upsertEcadBoardSession(ctx, {
          ...(args.boardId !== undefined ? { id: args.boardId } : {}),
          name: args.boardName ?? args.boardId ?? "ecad-board",
          kicadPcb: args.kicadPcb,
          ...(args.kicadSch !== undefined ? { kicadSch: args.kicadSch } : {}),
        });
        const base = (args.baseUrl ?? "https://modelscript.org").replace(/\/+$/, "");
        const encodedId = encodeURIComponent(session.id);
        return jsonToolResult({
          boardId: session.id,
          boardName: session.name,
          updatedAt: session.updatedAt,
          editorUrl: `${base}/ide?ecadBoard=${encodedId}`,
          canvasUrl: `${base}/canvas?ecadBoard=${encodedId}`,
          resources: [
            `ecad://boards`,
            `ecad://boards/${session.id}/netlist`,
            `ecad://boards/${session.id}/bom`,
            `ecad://boards/${session.id}/drc`,
          ],
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_start_job",
    "Start a long-running asynchronous ECAD job (synthesize, autoroute, repair, design_review, formal_verify) outside the 15s sync sandbox, optionally entering 'needs_input' when interactive design choices are under-specified.",
    {
      kind: z
        .enum(["synthesize", "autoroute", "repair", "design_review", "formal_verify"])
        .describe("Asynchronous ECAD workflow to execute"),
      params: z.record(z.string(), z.unknown()).describe("Job parameters matching the chosen workflow"),
      interactive: z
        .boolean()
        .optional()
        .describe(
          "When true, pause with 'needs_input' questions if key design parameters (e.g. layers/vendor) are omitted",
        ),
      timeoutMs: z.number().optional().describe("Optional job deadline in milliseconds (default: 120000)"),
    },
    withSandbox(
      "ecad_start_job",
      async (args: {
        kind: "synthesize" | "autoroute" | "repair" | "design_review" | "formal_verify";
        params: Record<string, unknown>;
        interactive?: boolean | undefined;
        timeoutMs?: number | undefined;
      }) => {
        const manager = ensureJobManager(ctx);
        const initialQuestions: McpJobQuestion[] = [];
        if (args.interactive && args.kind === "synthesize") {
          if (args.params["layers"] === undefined) {
            initialQuestions.push({
              id: "layers",
              prompt: "How many copper layers should the synthesized PCB target?",
              choices: ["2", "4"],
              defaultValue: "2",
              required: true,
            });
          }
          if (args.params["vendor"] === undefined) {
            initialQuestions.push({
              id: "vendor",
              prompt: "Which fabrication vendor rules/quote profile should be used?",
              choices: ["jlcpcb", "pcbway", "oshpark"],
              defaultValue: "jlcpcb",
              required: true,
            });
          }
        }

        const record = manager.startJob(
          args.kind,
          async (jobCtx) => {
            const p = args.params;
            if (args.kind === "synthesize") {
              jobCtx.reportProgress(15, "loading_synthesizer", "Starting prompt-to-PCB synthesis");
              const { synthesizeBoardFromPrompt } = await import("@modelscript/kicad");
              const layersAnswer = jobCtx.answers["layers"] ?? p["layers"];
              const vendorAnswer = jobCtx.answers["vendor"] ?? p["vendor"];
              const basePrompt = String(p["prompt"] ?? "2-layer utility PCB");
              const enrichedPrompt = [
                basePrompt,
                layersAnswer !== undefined ? `${String(layersAnswer)}-layer stackup` : "",
                vendorAnswer !== undefined ? `target fab ${String(vendorAnswer)}` : "",
              ]
                .filter(Boolean)
                .join(", ");
              const res = await synthesizeBoardFromPrompt({
                prompt: enrichedPrompt,
                ...(Array.isArray(p["datasheetTexts"]) ? { datasheetTexts: p["datasheetTexts"] as string[] } : {}),
                ...(typeof p["boardName"] === "string" ? { boardName: p["boardName"] } : {}),
                ...(typeof p["includeEnclosure"] === "boolean" ? { includeEnclosure: p["includeEnclosure"] } : {}),
                ...(typeof p["includeQuote"] === "boolean" ? { includeQuote: p["includeQuote"] } : {}),
                ...(typeof p["seed"] === "number" ? { seed: p["seed"] } : {}),
              });
              upsertEcadBoardSession(ctx, {
                name: res.boardName,
                kicadPcb: res.kicadPcb,
                kicadSch: res.kicadSch,
                drcSummary: res.drcReport,
                bomSummary: res.bom,
              });
              jobCtx.reportProgress(100, "completed", `Synthesized board '${res.boardName}'`);
              return res;
            }

            if (args.kind === "autoroute") {
              jobCtx.reportProgress(20, "autorouting", "Running multi-layer PathFinder autorouter");
              const { autorouteKiCadBoard } = await import("@modelscript/kicad");
              const source = String(p["kicadSexpr"] ?? p["kicadPcb"] ?? "");
              const res = autorouteKiCadBoard(source);
              jobCtx.reportProgress(100, "completed", "Autorouting finished");
              return res;
            }

            if (args.kind === "repair") {
              jobCtx.reportProgress(20, "cegis_repair", "Running closed-loop CEGIS PCB repair");
              const { parseKiCadBoard, repairKiCadBoard } = await import("@modelscript/kicad");
              const board = parseKiCadBoard(String(p["kicadSexpr"] ?? p["kicadPcb"] ?? ""));
              const res = repairKiCadBoard(board);
              jobCtx.reportProgress(100, "completed", "CEGIS repair finished");
              return res;
            }

            if (args.kind === "design_review") {
              jobCtx.reportProgress(20, "reviewing", "Running datasheet-grounded hardware design review");
              const { runHardwareDesignReview } = await import("@modelscript/kicad");
              const res = runHardwareDesignReview({
                kicadPcb: String(p["kicadPcb"] ?? p["kicadSexpr"] ?? ""),
                ...(typeof p["kicadSch"] === "string" ? { kicadSch: p["kicadSch"] } : {}),
                ...(Array.isArray(p["datasheetTexts"]) ? { datasheetTexts: p["datasheetTexts"] as string[] } : {}),
                ...(Array.isArray(p["datasheetPdfsBase64"])
                  ? { datasheetPdfsBase64: p["datasheetPdfsBase64"] as string[] }
                  : {}),
                ...(typeof p["firmwareSource"] === "string" ? { firmwareSource: p["firmwareSource"] } : {}),
              });
              jobCtx.reportProgress(100, "completed", `Design review score ${res.score}/100`);
              return res;
            }

            // formal_verify
            jobCtx.reportProgress(20, "formal_verify", "Running Nelson-Oppen 8-corner ECAD proof");
            const { parseKiCadBoard, verifyKiCadBoardFormal } = await import("@modelscript/kicad");
            const board = parseKiCadBoard(String(p["kicadPcb"] ?? p["kicadSexpr"] ?? ""));
            const res = verifyKiCadBoardFormal(board);
            jobCtx.reportProgress(100, "completed", "Formal verification finished");
            return res;
          },
          {
            ...(initialQuestions.length > 0 ? { initialQuestions } : {}),
            ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          },
        );
        return jsonToolResult(record as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_get_job",
    "Poll status, progress percentage, pending 'needs_input' clarification questions, logs, and final result of an async ECAD job.",
    {
      jobId: z.string().describe("Job ID returned by ecad_start_job"),
    },
    withSandbox(
      "ecad_get_job",
      async (args: { jobId: string }) => {
        const manager = ensureJobManager(ctx);
        const job = manager.getJob(args.jobId);
        if (!job) {
          throw new Error(`ECAD job '${args.jobId}' not found.`);
        }
        return jsonToolResult(job as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_answer_question",
    "Submit human/agent answers to pending clarification questions on a 'needs_input' ECAD job and resume execution.",
    {
      jobId: z.string().describe("Job ID in 'needs_input' status"),
      answers: z.record(z.string(), z.string()).describe("Map of questionId -> answer string"),
    },
    withSandbox(
      "ecad_answer_question",
      async (args: { jobId: string; answers: Record<string, string> }) => {
        const manager = ensureJobManager(ctx);
        const updated = await manager.answerQuestion(args.jobId, args.answers);
        return jsonToolResult(updated as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_cancel_job",
    "Cancel an active, queued, or waiting-for-input asynchronous ECAD job.",
    {
      jobId: z.string().describe("Job ID to cancel"),
    },
    withSandbox(
      "ecad_cancel_job",
      async (args: { jobId: string }) => {
        const manager = ensureJobManager(ctx);
        const cancelled = manager.cancelJob(args.jobId);
        if (!cancelled) {
          throw new Error(`ECAD job '${args.jobId}' not found.`);
        }
        return jsonToolResult(cancelled as unknown as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );
}
