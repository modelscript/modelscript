// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { validateSimReadyUsd } from "@modelscript/cad";
import {
  CarbonErpConnector,
  PrinterBridge,
  SlicerCliAdapter,
  type CarbonBomRow,
  type CarbonFetchLike,
  type PrinterTransportFactory,
  type SlicerCommandRunner,
} from "@modelscript/exchange";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { registerFactoryTools } from "./factory-tools.js";
import { getErrorMessage, resolveSourceOrWorkspaceFile, resolveWorkspacePath } from "./shared.js";
import { registerUmpTools } from "./ump-tools.js";

let testPrinterTransportFactory: PrinterTransportFactory | undefined;
let testCarbonFetch: CarbonFetchLike | undefined;
let testSlicerRunner: SlicerCommandRunner | undefined;

/**
 * Allows unit tests to inject a mock {@link PrinterTransportFactory} without opening
 * live MQTT/FTPS or Moonraker HTTP sockets. Pass `undefined` to restore defaults.
 */
export function setPrinterTransportFactoryForTests(factory: PrinterTransportFactory | undefined): void {
  testPrinterTransportFactory = factory;
}

/**
 * Allows unit tests to inject a mock {@link CarbonFetchLike} HTTP transport
 * for `CarbonErpConnector`. Pass `undefined` to restore `globalThis.fetch`.
 */
export function setCarbonFetchForTests(fetchFn: CarbonFetchLike | undefined): void {
  testCarbonFetch = fetchFn;
}

/**
 * Allows unit tests to inject a mock {@link SlicerCommandRunner} instead of
 * spawning OrcaSlicer / PrusaSlicer binaries. Pass `undefined` to restore defaults.
 */
export function setSlicerRunnerForTests(runner: SlicerCommandRunner | undefined): void {
  testSlicerRunner = runner;
}

function createPrinterBridge(args: {
  backend: "bambu" | "klipper";
  host: string;
  port?: number | undefined;
  serialNumber?: string | undefined;
  accessCode?: string | undefined;
  apiKey?: string | undefined;
  useTls?: boolean | undefined;
}): PrinterBridge {
  return new PrinterBridge({
    backend: args.backend,
    host: args.host,
    port: args.port,
    serialNumber: args.serialNumber,
    accessCode: args.accessCode,
    apiKey: args.apiKey,
    useTls: args.useTls,
    transportFactory: testPrinterTransportFactory,
  });
}

function createCarbonConnector(args: {
  baseUrl: string;
  apiKey: string;
  companyId?: string | undefined;
}): CarbonErpConnector {
  return new CarbonErpConnector({
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    companyId: args.companyId,
    fetch: testCarbonFetch,
  });
}

function parseBomRows(rawRows: unknown[]): CarbonBomRow[] {
  return rawRows.map((entry, idx) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`Invalid BoM row at index ${idx}: expected an object.`);
    }
    const rec = entry as Record<string, unknown>;
    const partNumber = typeof rec["partNumber"] === "string" ? rec["partNumber"] : "";
    const quantity = typeof rec["quantity"] === "number" ? rec["quantity"] : Number(rec["quantity"]);
    const rawChildren = Array.isArray(rec["children"]) ? rec["children"] : undefined;
    return {
      partNumber,
      name: typeof rec["name"] === "string" ? rec["name"] : undefined,
      revision: typeof rec["revision"] === "string" ? rec["revision"] : undefined,
      quantity,
      unitOfMeasure: typeof rec["unitOfMeasure"] === "string" ? rec["unitOfMeasure"] : undefined,
      makeOrBuy:
        rec["makeOrBuy"] === "make" || rec["makeOrBuy"] === "buy" || rec["makeOrBuy"] === "phantom"
          ? rec["makeOrBuy"]
          : undefined,
      material: typeof rec["material"] === "string" ? rec["material"] : undefined,
      notes: typeof rec["notes"] === "string" ? rec["notes"] : undefined,
      children: rawChildren ? parseBomRows(rawChildren) : undefined,
    };
  });
}

/**
 * Registers Manufacturing (Slicer CLI, Bambu/Klipper Printer Bridge),
 * Carbon ERP/MES/QMS Connector, and SimReady OpenUSD validation MCP tools.
 */
export function registerManufacturingTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "mfg_slice_model",
    "Slices a 3D CAD mesh (.stl, .3mf, .step) via OrcaSlicer or PrusaSlicer CLI and parses estimated print time, filament usage, and layer count from G-code.",
    {
      inputPath: z.string().describe("Workspace-relative path to input .stl / .3mf / .step model"),
      outputPath: z.string().describe("Workspace-relative path for generated .gcode / .3mf output"),
      slicer: z.enum(["orcaslicer", "prusaslicer"]).optional().describe("Slicer CLI backend (default: orcaslicer)"),
      profileConfigPath: z.string().optional().describe("Optional workspace-relative slicer profile (.ini / .json)"),
      layerHeightMm: z.number().positive().optional().describe("Layer height in millimeters"),
      infillDensity: z.number().min(0).max(100).optional().describe("Infill density (0-100% or 0-1 fraction)"),
      supports: z
        .union([z.boolean(), z.enum(["none", "normal", "tree"])])
        .optional()
        .describe("Support generation mode"),
      nozzleDiameterMm: z.number().positive().optional().describe("Nozzle diameter in millimeters"),
      plateIndex: z.number().int().min(0).optional().describe("Plate index for OrcaSlicer (default: 0)"),
      gcodeText: z.string().optional().describe("Optional G-code text override for print estimate parsing"),
    },
    withSandbox("mfg_slice_model", async (args) => {
      try {
        const safeInput = resolveWorkspacePath(args.inputPath);
        const safeOutput = resolveWorkspacePath(args.outputPath);
        const safeProfile = args.profileConfigPath ? resolveWorkspacePath(args.profileConfigPath) : undefined;

        const adapter = new SlicerCliAdapter({
          slicer: args.slicer,
          runner: testSlicerRunner,
        });
        const result = await adapter.sliceModel(safeInput, safeOutput, {
          slicer: args.slicer,
          profileConfigPath: safeProfile,
          layerHeightMm: args.layerHeightMm,
          infillDensity: args.infillDensity,
          supports: args.supports,
          nozzleDiameterMm: args.nozzleDiameterMm,
          plateIndex: args.plateIndex,
          gcodeText: args.gcodeText,
        });

        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_slice_model error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "mfg_printer_status",
    "Queries unified printer telemetry (state, progress, nozzle/bed/chamber temperatures, layer count) and optional Bambu AMS / Klipper MMU status.",
    {
      backend: z.enum(["bambu", "klipper"]).describe("Printer control backend"),
      host: z.string().describe("Printer LAN IP or hostname"),
      port: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Printer port (e.g. 8883 for Bambu MQTT, 7125 for Moonraker)"),
      serialNumber: z.string().optional().describe("Bambu Lab printer serial number"),
      accessCode: z.string().optional().describe("Bambu Lab LAN access code"),
      apiKey: z.string().optional().describe("Moonraker X-Api-Key"),
      useTls: z.boolean().optional().describe("Use TLS/HTTPS transport"),
      includeAms: z.boolean().optional().describe("Include AMS/MMU filament tray status (default: true)"),
    },
    withSandbox("mfg_printer_status", async (args) => {
      const bridge = createPrinterBridge(args);
      try {
        const status = await bridge.getStatus();
        const ams = args.includeAms !== false ? await bridge.getAmsStatus() : undefined;
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ status, ams }, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_printer_status error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      } finally {
        await bridge.close();
      }
    }),
  );

  server.tool(
    "mfg_printer_control",
    "Controls a Bambu Lab or Klipper 3D printer (upload, start, pause, resume, cancel, set_temps). Defaults to `dryRun: true` for start, cancel, and set_temps commands.",
    {
      backend: z.enum(["bambu", "klipper"]).describe("Printer control backend"),
      host: z.string().describe("Printer LAN IP or hostname"),
      port: z.number().int().positive().optional().describe("Printer port"),
      serialNumber: z.string().optional().describe("Bambu Lab printer serial number"),
      accessCode: z.string().optional().describe("Bambu Lab LAN access code"),
      apiKey: z.string().optional().describe("Moonraker X-Api-Key"),
      useTls: z.boolean().optional().describe("Use TLS/HTTPS transport"),
      action: z
        .enum(["upload", "start", "pause", "resume", "cancel", "set_temps"])
        .describe("Printer control operation"),
      filename: z.string().optional().describe("Target G-code / 3MF filename on the printer"),
      gcodePath: z.string().optional().describe("Workspace-relative G-code/3MF file path for 'upload'"),
      gcodeContent: z.string().optional().describe("Inline G-code text payload for 'upload'"),
      nozzleC: z.number().min(0).max(350).optional().describe("Target nozzle temperature in °C for 'set_temps'"),
      bedC: z.number().min(0).max(150).optional().describe("Target bed temperature in °C for 'set_temps'"),
      dryRun: z
        .boolean()
        .optional()
        .describe(
          "If true, validates and returns planned payload without executing (defaults true for start/cancel/set_temps)",
        ),
    },
    withSandbox("mfg_printer_control", async (args) => {
      const requiresDryRunDefault = args.action === "start" || args.action === "cancel" || args.action === "set_temps";
      const dryRun = args.dryRun ?? requiresDryRunDefault;
      const bridge = createPrinterBridge(args);

      try {
        if (args.action === "upload") {
          let bytes: Uint8Array;
          let resolvedName = args.filename?.trim();
          if (args.gcodePath) {
            const safePath = resolveWorkspacePath(args.gcodePath);
            bytes = fs.readFileSync(safePath);
            if (!resolvedName) {
              resolvedName = path.basename(safePath);
            }
          } else if (args.gcodeContent !== undefined) {
            bytes = new TextEncoder().encode(args.gcodeContent);
          } else {
            throw new Error("Action 'upload' requires either 'gcodePath' or 'gcodeContent'.");
          }
          if (!resolvedName) {
            throw new Error("Action 'upload' requires 'filename' when using inline 'gcodeContent'.");
          }
          if (dryRun) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      backend: args.backend,
                      action: args.action,
                      dryRun: true,
                      executed: false,
                      planned: { filename: resolvedName, byteLength: bytes.byteLength },
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }
          const result = await bridge.uploadJob(resolvedName, bytes);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { backend: args.backend, action: args.action, dryRun: false, executed: true, result },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (args.action === "start") {
          if (!args.filename?.trim()) {
            throw new Error("Action 'start' requires 'filename'.");
          }
          if (dryRun) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      backend: args.backend,
                      action: args.action,
                      dryRun: true,
                      executed: false,
                      planned: { filename: args.filename },
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }
          const result = await bridge.startPrint(args.filename);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { backend: args.backend, action: args.action, dryRun: false, executed: true, result },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (args.action === "set_temps") {
          if (args.nozzleC === undefined || args.bedC === undefined) {
            throw new Error("Action 'set_temps' requires both 'nozzleC' and 'bedC'.");
          }
          if (dryRun) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      backend: args.backend,
                      action: args.action,
                      dryRun: true,
                      executed: false,
                      planned: { nozzleC: args.nozzleC, bedC: args.bedC },
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }
          const result = await bridge.setTargetTemps(args.nozzleC, args.bedC);
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { backend: args.backend, action: args.action, dryRun: false, executed: true, result },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (dryRun) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { backend: args.backend, action: args.action, dryRun: true, executed: false },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const result =
          args.action === "pause"
            ? await bridge.pausePrint()
            : args.action === "resume"
              ? await bridge.resumePrint()
              : await bridge.cancelPrint();

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { backend: args.backend, action: args.action, dryRun: false, executed: true, result },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_printer_control error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      } finally {
        await bridge.close();
      }
    }),
  );

  server.tool(
    "mfg_carbon_sync_bom",
    "Synchronizes a hierarchical Bill of Materials (parts, nested BoM rows, revision tracking) to Carbon ERP/MES (`crbnos/carbon`).",
    {
      baseUrl: z.string().describe("Carbon ERP instance base URL"),
      apiKey: z.string().describe("Carbon API bearer key"),
      companyId: z.string().optional().describe("Optional Carbon company ID header"),
      rootPartNumber: z.string().describe("Top-level assembly/part number"),
      rootName: z.string().optional().describe("Top-level part display name"),
      revision: z.string().describe("Engineering revision identifier (e.g. 'A' or '1.0')"),
      effectiveDate: z.string().optional().describe("ISO effective date (YYYY-MM-DD)"),
      status: z.enum(["draft", "released", "obsolete"]).optional().describe("BoM lifecycle status"),
      description: z.string().optional().describe("Revision change description"),
      items: z
        .array(z.record(z.string(), z.unknown()))
        .describe("Nested BoM rows containing partNumber, quantity, optional revision/makeOrBuy/children"),
    },
    withSandbox("mfg_carbon_sync_bom", async (args) => {
      try {
        const connector = createCarbonConnector(args);
        const items = parseBomRows(args.items);
        const result = await connector.syncBom({
          rootPartNumber: args.rootPartNumber,
          rootName: args.rootName,
          revision: args.revision,
          effectiveDate: args.effectiveDate,
          status: args.status,
          description: args.description,
          items,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_carbon_sync_bom error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "mfg_carbon_create_job",
    "Creates a Carbon ERP/MES production work order linking a part revision, quantity, due date, routing steps, and optional slicer print estimates.",
    {
      baseUrl: z.string().describe("Carbon ERP instance base URL"),
      apiKey: z.string().describe("Carbon API bearer key"),
      companyId: z.string().optional().describe("Optional Carbon company ID header"),
      partNumber: z.string().describe("Part number to manufacture"),
      revision: z.string().describe("Target part revision"),
      quantity: z.number().positive().describe("Production quantity"),
      dueDate: z.string().describe("Target completion ISO date (YYYY-MM-DD)"),
      jobNumber: z.string().optional().describe("Optional explicit job/work-order number"),
      priority: z.enum(["low", "normal", "high", "urgent"]).optional().describe("Scheduling priority"),
      notes: z.string().optional().describe("Shop-floor traveler notes"),
      routingSteps: z
        .array(
          z.object({
            sequence: z.number().int().positive(),
            operationName: z.string(),
            workCenter: z.string(),
            processType: z.enum(["3d_print", "cnc", "assembly", "inspection", "other"]).optional(),
            setupMinutes: z.number().nonnegative().optional(),
            runMinutesPerUnit: z.number().nonnegative().optional(),
            instructions: z.string().optional(),
          }),
        )
        .optional()
        .describe("Ordered manufacturing routing operations"),
      slicerEstimate: z
        .object({
          estimatedTimeSeconds: z.number().nullable().optional(),
          filamentMassGrams: z.number().nullable().optional(),
          layerCount: z.number().nullable().optional(),
        })
        .optional()
        .describe("Optional slicer time/mass estimate attached to the job"),
    },
    withSandbox("mfg_carbon_create_job", async (args) => {
      try {
        const connector = createCarbonConnector(args);
        const result = await connector.createWorkOrder({
          partNumber: args.partNumber,
          revision: args.revision,
          quantity: args.quantity,
          dueDate: args.dueDate,
          jobNumber: args.jobNumber,
          priority: args.priority,
          notes: args.notes,
          routingSteps: args.routingSteps,
          slicerEstimate: args.slicerEstimate,
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_carbon_create_job error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "usd_validate_simready",
    "Validates an OpenUSD (.usda) scene against SimReady USD physics, collider, mass, and stage metadata requirements.",
    {
      source: z.string().describe("OpenUSD (.usda) source text or workspace-relative .usda file path"),
    },
    withSandbox("usd_validate_simready", async (args) => {
      try {
        const usdaSource = resolveSourceOrWorkspaceFile(args.source);
        const report = validateSimReadyUsd(usdaSource);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `usd_validate_simready error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  registerUmpTools(server, _ctx);
  registerFactoryTools(server, _ctx);
}
