// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  exportJlcpcbBomAndCpl,
  importEasyEdaProBoard,
  importEasyEdaProSchematic,
  type PCBLayout,
} from "@modelscript/eda";
import {
  BlenderBridge,
  FreeCadBridge,
  HttpJsonRpcTransport,
  KiCadIpcBridge,
  MatlabBridge,
  type BridgeRpcTransport,
} from "@modelscript/exchange";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, resolveSourceOrWorkspaceFile, resolveWorkspacePath } from "./shared.js";

export type OpenBridgeKind = "freecad" | "blender" | "kicad" | "matlab";

export type OpenBridgeTransportFactory = (bridgeKind: OpenBridgeKind, endpoint?: string) => BridgeRpcTransport;

let testTransportFactory: OpenBridgeTransportFactory | undefined;

/**
 * Allows unit tests to inject an in-process mock JSON-RPC transport factory
 * for FreeCAD, Blender, KiCad IPC, and MATLAB bridges without launching external processes.
 */
export function setOpenBridgeTransportFactoryForTests(factory: OpenBridgeTransportFactory | undefined): void {
  testTransportFactory = factory;
}

function resolveBridgeTransport(kind: OpenBridgeKind, endpoint?: string, timeoutMs?: number): BridgeRpcTransport {
  if (testTransportFactory) {
    return testTransportFactory(kind, endpoint);
  }
  if (endpoint && endpoint.trim() !== "") {
    return new HttpJsonRpcTransport(endpoint.trim(), { defaultTimeoutMs: timeoutMs });
  }
  throw new Error(
    `No transport configured for '${kind}' bridge. Provide an HTTP JSON-RPC 'endpoint' or register a bridge transport.`,
  );
}

function loadEasyEdaInput(input: string | undefined, base64Zip: string | undefined): string | Uint8Array {
  if (base64Zip && base64Zip.trim() !== "") {
    return new Uint8Array(Buffer.from(base64Zip.trim(), "base64"));
  }
  if (!input || input.trim() === "") {
    throw new Error("Provide either 'input' (EasyEDA Pro JSON/.epcb/.epro path) or 'base64Zip'.");
  }
  const trimmed = input.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.includes("\n")) {
    return input;
  }
  const safePath = resolveWorkspacePath(trimmed);
  if (fs.existsSync(safePath)) {
    return new Uint8Array(fs.readFileSync(safePath));
  }
  return input;
}

/**
 * Registers Open-Tool ECAD/CAD/3D/MATLAB Bridge MCP tools:
 *   - `ecad_easyeda_import`
 *   - `ecad_jlcpcb_bom_export`
 *   - `bridge_freecad_exec`
 *   - `bridge_blender_exec`
 *   - `bridge_kicad_ipc_sync`
 *   - `bridge_matlab_eval`
 */
export function registerOpenBridgeTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "ecad_easyeda_import",
    "Imports EasyEDA Pro board/schematic files (.epro ZIP, .epcb/.esch ASCII, or JSON) into ModelScript's canonical PCBLayout with LCSC part numbers and schematic netlists.",
    {
      input: z
        .string()
        .optional()
        .describe("Inline EasyEDA Pro JSON/NDJSON string or workspace-relative path to .epro/.epcb/.esch/.json"),
      base64Zip: z.string().optional().describe("Optional base64-encoded .epro ZIP archive bytes"),
      mode: z
        .enum(["board", "schematic", "both"])
        .default("board")
        .describe("Import mode: board layout, schematic netlist, or both"),
      outputLayoutPath: z
        .string()
        .optional()
        .describe("Optional workspace-relative path to write the imported PCBLayout JSON"),
    },
    withSandbox("ecad_easyeda_import", async (args) => {
      try {
        const data = loadEasyEdaInput(args.input, args.base64Zip);
        const mode = args.mode ?? "board";
        const response: Record<string, unknown> = { mode };

        if (mode === "board" || mode === "both") {
          const board = importEasyEdaProBoard(data);
          response["board"] = board;
          if (args.outputLayoutPath) {
            const outPath = resolveWorkspacePath(args.outputLayoutPath);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, JSON.stringify(board.layout, null, 2), "utf-8");
            response["writtenLayoutPath"] = outPath;
          }
        }

        if (mode === "schematic" || mode === "both") {
          const schematic = importEasyEdaProSchematic(data);
          response["schematic"] = schematic;
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(response, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ecad_easyeda_import error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "ecad_jlcpcb_bom_export",
    "Generates JLCPCB-ready BOM CSV (Comment,Designator,Footprint,LCSC Part #) and Pick-and-Place CPL CSV (Designator,Val,Package,Mid X,Mid Y,Rotation,Layer) from a PCBLayout or EasyEDA Pro file.",
    {
      layoutJson: z
        .string()
        .optional()
        .describe("Inline PCBLayout JSON or workspace-relative path to a PCBLayout JSON file"),
      easyedaInput: z
        .string()
        .optional()
        .describe("Inline EasyEDA Pro JSON/.epcb string or workspace-relative .epro/.json path"),
      lcscMap: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional map of reference designator -> LCSC part number (e.g. { R1: 'C25804' })"),
      outputDir: z.string().optional().describe("Optional workspace-relative directory to write bom.csv and cpl.csv"),
    },
    withSandbox("ecad_jlcpcb_bom_export", async (args) => {
      try {
        let layout: PCBLayout;
        let inferredLcsc: Record<string, string> = {};

        if (args.easyedaInput) {
          const data = loadEasyEdaInput(args.easyedaInput, undefined);
          const imported = importEasyEdaProBoard(data);
          layout = imported.layout;
          inferredLcsc = imported.lcscParts;
        } else if (args.layoutJson) {
          const raw = resolveSourceOrWorkspaceFile(args.layoutJson);
          layout = JSON.parse(raw) as PCBLayout;
        } else {
          throw new Error("Provide either 'layoutJson' or 'easyedaInput'.");
        }

        const mergedLcsc = { ...inferredLcsc, ...(args.lcscMap ?? {}) };
        const exported = exportJlcpcbBomAndCpl(layout, mergedLcsc);
        const writtenFiles: string[] = [];

        if (args.outputDir) {
          const outDir = resolveWorkspacePath(args.outputDir);
          fs.mkdirSync(outDir, { recursive: true });
          const bomPath = path.join(outDir, "bom.csv");
          const cplPath = path.join(outDir, "cpl.csv");
          fs.writeFileSync(bomPath, exported.bomCsv, "utf-8");
          fs.writeFileSync(cplPath, exported.cplCsv, "utf-8");
          writtenFiles.push(bomPath, cplPath);
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...exported,
                  ...(writtenFiles.length > 0 ? { writtenFiles } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `ecad_jlcpcb_bom_export error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "bridge_freecad_exec",
    "Executes parametric CAD operations on a live FreeCAD JSON-RPC bridge (createDocument, addFeature, setParameter, exportStep, evalPython).",
    {
      action: z
        .enum(["createDocument", "addFeature", "setParameter", "exportStep", "evalPython"])
        .describe("FreeCAD bridge operation"),
      endpoint: z.string().optional().describe("HTTP JSON-RPC bridge URL (e.g. http://127.0.0.1:9100/rpc)"),
      timeoutMs: z.number().int().positive().optional().describe("RPC timeout in milliseconds"),
      docName: z.string().optional().describe("Target FreeCAD document name"),
      label: z.string().optional().describe("Optional document label for createDocument"),
      featureType: z.string().optional().describe("FreeCAD feature type (e.g. 'Part::Box')"),
      featureName: z.string().optional().describe("Feature object name"),
      properties: z.record(z.string(), z.unknown()).optional().describe("Feature properties dictionary"),
      objectName: z.string().optional().describe("Object name for setParameter"),
      parameter: z.string().optional().describe("Parameter name for setParameter"),
      value: z.unknown().optional().describe("Parameter value for setParameter"),
      outputPath: z.string().optional().describe("Workspace-relative STEP output path for exportStep"),
      objects: z.array(z.string()).optional().describe("Optional object names subset for exportStep"),
      code: z.string().optional().describe("Python script for evalPython"),
    },
    withSandbox("bridge_freecad_exec", async (args) => {
      const transport = resolveBridgeTransport("freecad", args.endpoint, args.timeoutMs);
      const bridge = new FreeCadBridge({ transport, timeoutMs: args.timeoutMs });
      try {
        let result: unknown;
        switch (args.action) {
          case "createDocument":
            if (!args.docName) throw new Error("'docName' is required for createDocument.");
            result = await bridge.createDocument(args.docName, {
              label: args.label,
              timeoutMs: args.timeoutMs,
            });
            break;
          case "addFeature":
            if (!args.docName || !args.featureType || !args.featureName) {
              throw new Error("'docName', 'featureType', and 'featureName' are required for addFeature.");
            }
            result = await bridge.addFeature(
              args.docName,
              {
                type: args.featureType,
                name: args.featureName,
                properties: args.properties,
              },
              args.timeoutMs,
            );
            break;
          case "setParameter":
            if (!args.docName || !args.objectName || !args.parameter) {
              throw new Error("'docName', 'objectName', and 'parameter' are required for setParameter.");
            }
            result = await bridge.setParameter(
              args.docName,
              args.objectName,
              args.parameter,
              args.value,
              args.timeoutMs,
            );
            break;
          case "exportStep": {
            if (!args.docName || !args.outputPath) {
              throw new Error("'docName' and 'outputPath' are required for exportStep.");
            }
            const safeOutput = resolveWorkspacePath(args.outputPath);
            result = await bridge.exportStep(args.docName, safeOutput, {
              objects: args.objects,
              timeoutMs: args.timeoutMs,
            });
            break;
          }
          case "evalPython":
            if (!args.code) throw new Error("'code' is required for evalPython.");
            result = await bridge.evalPython(args.code, {
              docName: args.docName,
              timeoutMs: args.timeoutMs,
            });
            break;
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `bridge_freecad_exec error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      } finally {
        await bridge.close();
      }
    }),
  );

  server.tool(
    "bridge_blender_exec",
    "Executes 3D scene/mesh/rendering operations on a live Blender JSON-RPC bridge (getSceneInfo, createMeshObject, assignMaterial, renderViewport, evalPython).",
    {
      action: z
        .enum(["getSceneInfo", "createMeshObject", "assignMaterial", "renderViewport", "evalPython"])
        .describe("Blender bridge operation"),
      endpoint: z.string().optional().describe("HTTP JSON-RPC bridge URL"),
      timeoutMs: z.number().int().positive().optional().describe("RPC timeout in milliseconds"),
      sceneName: z.string().optional().describe("Target scene name"),
      objectName: z.string().optional().describe("Mesh or target object name"),
      vertices: z
        .array(z.tuple([z.number(), z.number(), z.number()]))
        .optional()
        .describe("Mesh vertices"),
      faces: z.array(z.array(z.number().int().nonnegative())).optional().describe("Mesh face index loops"),
      location: z.tuple([z.number(), z.number(), z.number()]).optional().describe("Object XYZ location"),
      collection: z.string().optional().describe("Target Blender collection"),
      material: z
        .object({
          name: z.string(),
          baseColor: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
          metallic: z.number().optional(),
          roughness: z.number().optional(),
          properties: z.record(z.string(), z.unknown()).optional(),
        })
        .optional()
        .describe("Material specification for assignMaterial"),
      outputPath: z.string().optional().describe("Workspace-relative render output image path"),
      engine: z.enum(["CYCLES", "BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "WORKBENCH"]).optional(),
      samples: z.number().int().positive().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      camera: z.string().optional(),
      code: z.string().optional().describe("Python script for evalPython"),
    },
    withSandbox("bridge_blender_exec", async (args) => {
      const transport = resolveBridgeTransport("blender", args.endpoint, args.timeoutMs);
      const bridge = new BlenderBridge({ transport, timeoutMs: args.timeoutMs });
      try {
        let result: unknown;
        switch (args.action) {
          case "getSceneInfo":
            result = await bridge.getSceneInfo({
              sceneName: args.sceneName,
              timeoutMs: args.timeoutMs,
            });
            break;
          case "createMeshObject":
            if (!args.objectName || !args.vertices || !args.faces) {
              throw new Error("'objectName', 'vertices', and 'faces' are required for createMeshObject.");
            }
            result = await bridge.createMeshObject(
              {
                name: args.objectName,
                vertices: args.vertices,
                faces: args.faces,
                location: args.location,
                collection: args.collection,
              },
              args.timeoutMs,
            );
            break;
          case "assignMaterial":
            if (!args.objectName || !args.material) {
              throw new Error("'objectName' and 'material' are required for assignMaterial.");
            }
            result = await bridge.assignMaterial(args.objectName, args.material, args.timeoutMs);
            break;
          case "renderViewport": {
            if (!args.outputPath) {
              throw new Error("'outputPath' is required for renderViewport.");
            }
            const safeOutput = resolveWorkspacePath(args.outputPath);
            result = await bridge.renderViewport({
              outputPath: safeOutput,
              engine: args.engine,
              samples: args.samples,
              width: args.width,
              height: args.height,
              camera: args.camera,
              timeoutMs: args.timeoutMs,
            });
            break;
          }
          case "evalPython":
            if (!args.code) throw new Error("'code' is required for evalPython.");
            result = await bridge.evalPython(args.code, { timeoutMs: args.timeoutMs });
            break;
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `bridge_blender_exec error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      } finally {
        await bridge.close();
      }
    }),
  );

  server.tool(
    "bridge_kicad_ipc_sync",
    "Synchronizes PCB state, footprints, DRC runs, and Gerber exports with a live KiCad IPC JSON-RPC bridge.",
    {
      action: z
        .enum(["getBoardState", "syncFootprints", "runDrc", "exportGerbers"])
        .describe("KiCad IPC bridge operation"),
      endpoint: z.string().optional().describe("HTTP JSON-RPC bridge URL"),
      timeoutMs: z.number().int().positive().optional().describe("RPC timeout in milliseconds"),
      boardPath: z.string().optional().describe("Optional workspace-relative .kicad_pcb path"),
      includeNets: z.boolean().optional().describe("Include net list in getBoardState"),
      footprints: z
        .array(
          z.object({
            refDes: z.string(),
            footprint: z.string(),
            xMm: z.number(),
            yMm: z.number(),
            rotationDeg: z.number().optional(),
            layer: z.string().optional(),
            value: z.string().optional(),
          }),
        )
        .optional()
        .describe("Footprint placements to sync"),
      removeMissing: z.boolean().optional().describe("Remove footprints absent from sync payload"),
      refillZones: z.boolean().optional().describe("Refill copper zones before runDrc"),
      outputDir: z.string().optional().describe("Workspace-relative output directory for exportGerbers"),
      layers: z.array(z.string()).optional().describe("Optional layer list for exportGerbers"),
      includeDrill: z.boolean().optional().describe("Include Excellon drill files in exportGerbers"),
    },
    withSandbox("bridge_kicad_ipc_sync", async (args) => {
      const transport = resolveBridgeTransport("kicad", args.endpoint, args.timeoutMs);
      const bridge = new KiCadIpcBridge({ transport, timeoutMs: args.timeoutMs });
      try {
        const safeBoardPath = args.boardPath ? resolveWorkspacePath(args.boardPath) : undefined;
        let result: unknown;
        switch (args.action) {
          case "getBoardState":
            result = await bridge.getBoardState({
              boardPath: safeBoardPath,
              includeNets: args.includeNets,
              timeoutMs: args.timeoutMs,
            });
            break;
          case "syncFootprints":
            if (!args.footprints) {
              throw new Error("'footprints' array is required for syncFootprints.");
            }
            result = await bridge.syncFootprints(args.footprints, {
              boardPath: safeBoardPath,
              removeMissing: args.removeMissing,
              timeoutMs: args.timeoutMs,
            });
            break;
          case "runDrc":
            result = await bridge.runDrc({
              boardPath: safeBoardPath,
              refillZones: args.refillZones,
              timeoutMs: args.timeoutMs,
            });
            break;
          case "exportGerbers": {
            if (!args.outputDir) {
              throw new Error("'outputDir' is required for exportGerbers.");
            }
            const safeOutDir = resolveWorkspacePath(args.outputDir);
            result = await bridge.exportGerbers(safeOutDir, {
              boardPath: safeBoardPath,
              layers: args.layers,
              includeDrill: args.includeDrill,
              timeoutMs: args.timeoutMs,
            });
            break;
          }
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `bridge_kicad_ipc_sync error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      } finally {
        await bridge.close();
      }
    }),
  );

  server.tool(
    "bridge_matlab_eval",
    "Evaluates MATLAB scripts, runs matlab.unittest suites, inspects workspace variables, and runs checkcode diagnostics via MatlabBridge.",
    {
      action: z.enum(["evalScript", "runTests", "getWorkspaceVar", "checkCode"]).describe("MATLAB bridge operation"),
      endpoint: z.string().optional().describe("HTTP JSON-RPC bridge URL"),
      timeoutMs: z.number().int().positive().optional().describe("RPC timeout in milliseconds"),
      code: z.string().optional().describe("MATLAB script/expression for evalScript"),
      captureOutput: z.boolean().optional().describe("Capture stdout for evalScript (default: true)"),
      selector: z.string().optional().describe("Test selector string for runTests"),
      testPath: z.string().optional().describe("Workspace-relative test file/folder path for runTests"),
      testTag: z.string().optional().describe("Test tag filter for runTests"),
      testSuite: z.string().optional().describe("Test suite name for runTests"),
      varName: z.string().optional().describe("Workspace variable name for getWorkspaceVar"),
      fileOrCode: z.string().optional().describe("MATLAB source code or workspace file path for checkCode"),
      isFile: z.boolean().optional().describe("Treat fileOrCode as a workspace file path"),
    },
    withSandbox("bridge_matlab_eval", async (args) => {
      const transport = resolveBridgeTransport("matlab", args.endpoint, args.timeoutMs);
      const bridge = new MatlabBridge({ transport, timeoutMs: args.timeoutMs });
      try {
        let result: unknown;
        switch (args.action) {
          case "evalScript":
            if (!args.code) throw new Error("'code' is required for evalScript.");
            result = await bridge.evalScript(args.code, {
              captureOutput: args.captureOutput,
              timeoutMs: args.timeoutMs,
            });
            break;
          case "runTests":
            if (args.selector) {
              result = await bridge.runTests(args.selector, args.timeoutMs);
            } else {
              const safePath = args.testPath ? resolveWorkspacePath(args.testPath) : undefined;
              result = await bridge.runTests(
                {
                  path: safePath,
                  tag: args.testTag,
                  suite: args.testSuite,
                },
                args.timeoutMs,
              );
            }
            break;
          case "getWorkspaceVar":
            if (!args.varName) throw new Error("'varName' is required for getWorkspaceVar.");
            result = await bridge.getWorkspaceVar(args.varName, args.timeoutMs);
            break;
          case "checkCode": {
            if (!args.fileOrCode) throw new Error("'fileOrCode' is required for checkCode.");
            const target = args.isFile ? resolveWorkspacePath(args.fileOrCode) : args.fileOrCode;
            result = await bridge.checkCode(target, {
              isFile: args.isFile,
              timeoutMs: args.timeoutMs,
            });
            break;
          }
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `bridge_matlab_eval error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      } finally {
        await bridge.close();
      }
    }),
  );
}
