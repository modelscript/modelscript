// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  analyzeMeshQuality,
  BidirectionalCadSession,
  CadCommandBus,
  compileToStep,
  compileToUsd,
  createSdfKernel,
  createUsdzArchive,
  exportMeshToAsciiStl,
  ManifoldWorker,
  renderMeshOrthographicPng,
  renderMeshOrthographicSvg,
  type CadCommand,
  type ManifoldSurfaceMesh,
  type OrthographicViewName,
} from "@modelscript/cad";
import {
  buildScadFeatureTreeFromCst,
  evaluateScad,
  extractScadParametersFromCst,
  getScadParser,
  lintScadCst,
  ScadPatcher,
  type ScadCstNode,
} from "@modelscript/scad";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, jsonToolResult, resolveSourceOrWorkspaceFile, resolveWorkspacePath } from "./shared.js";

const EMPTY_MESH: ManifoldSurfaceMesh = {
  vertices: new Float32Array(0),
  indices: new Uint32Array(0),
  normals: new Float32Array(0),
  faceTagIndices: new Uint32Array(0),
  tags: [],
};

async function parseAndEvaluateScad(sourceInput: string, variables?: Record<string, number | string | boolean>) {
  const source = resolveSourceOrWorkspaceFile(sourceInput);
  const parser = await getScadParser();
  const tree = parser.parse(source);
  if (!tree) {
    throw new Error("Failed to parse OpenSCAD source.");
  }
  const rootNode = tree.rootNode as unknown as ScadCstNode;
  const diagnostics = lintScadCst(rootNode, source);
  const parameters = extractScadParametersFromCst(rootNode, source);
  const featureTree = buildScadFeatureTreeFromCst(rootNode, source);
  const evalResult = evaluateScad(rootNode, { variables });
  const solid = evalResult.solid ?? null;
  const mesh = solid ? ManifoldWorker.evaluateSolid(solid) : EMPTY_MESH;
  const metrics = analyzeMeshQuality(mesh);

  return {
    source,
    rootNode,
    diagnostics,
    parameters,
    featureTree,
    solid,
    mesh,
    metrics,
    evaluatedVariables: evalResult.variables,
  };
}

function buildThreeMfArchive(mesh: ManifoldSurfaceMesh, name: string): Uint8Array {
  const { vertices, indices } = mesh;
  const vertCount = Math.floor(vertices.length / 3);
  const triCount = Math.floor(indices.length / 3);

  const vertLines: string[] = [];
  for (let i = 0; i < vertCount; i++) {
    const vx = vertices[i * 3] ?? 0;
    const vy = vertices[i * 3 + 1] ?? 0;
    const vz = vertices[i * 3 + 2] ?? 0;
    vertLines.push(`          <vertex x="${vx.toFixed(6)}" y="${vy.toFixed(6)}" z="${vz.toFixed(6)}" />`);
  }
  const triLines: string[] = [];
  for (let t = 0; t < triCount; t++) {
    const v1 = indices[t * 3] ?? 0;
    const v2 = indices[t * 3 + 1] ?? 0;
    const v3 = indices[t * 3 + 2] ?? 0;
    triLines.push(`          <triangle v1="${v1}" v2="${v2}" v3="${v3}" />`);
  }

  const safeName = name.replace(/[<>&"']/g, "_");
  const modelXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    "  <resources>",
    `    <object id="1" name="${safeName}" type="model">`,
    "      <mesh>",
    "        <vertices>",
    ...vertLines,
    "        </vertices>",
    "        <triangles>",
    ...triLines,
    "        </triangles>",
    "      </mesh>",
    "    </object>",
    "  </resources>",
    "  <build>",
    '    <item objectid="1" />',
    "  </build>",
    "</model>",
  ].join("\n");

  const contentTypesXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />',
    '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />',
    "</Types>",
  ].join("\n");

  const relsXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />',
    "</Relationships>",
  ].join("\n");

  return createUsdzArchive({
    "[Content_Types].xml": contentTypesXml,
    "_rels/.rels": relsXml,
    "3D/3dmodel.model": modelXml,
  });
}

const kernelSessions = new Map<string, CadCommandBus>();

async function getOrCreateKernelBus(sessionId: string): Promise<CadCommandBus> {
  const existing = kernelSessions.get(sessionId);
  if (existing) return existing;
  const builder = await createSdfKernel();
  const bus = new CadCommandBus(new BidirectionalCadSession(builder));
  kernelSessions.set(sessionId, bus);
  return bus;
}

/**
 * Registers Parametric CAD (OpenSCAD / CSG / Multi-View Visual Critic) MCP tools.
 */
export function registerCadScadTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "cad_scad_evaluate",
    "Parses, lints, and evaluates OpenSCAD parametric CAD code into CSG geometry, returning CST parameters, feature tree, diagnostics, and watertightness/volume/AABB metrics.",
    {
      source: z.string().describe("OpenSCAD source code or workspace-relative .scad file path"),
      variables: z
        .record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
        .optional()
        .describe("Optional parameter overrides passed to the evaluator"),
    },
    withSandbox("cad_scad_evaluate", async (args) => {
      try {
        const res = await parseAndEvaluateScad(args.source, args.variables);
        return jsonToolResult({
          hasGeometry: res.solid !== null && res.metrics.triangleCount > 0,
          diagnostics: res.diagnostics,
          parameters: res.parameters.map((p) => ({ name: p.name, value: p.value, line: p.line })),
          featureTree: res.featureTree,
          metrics: res.metrics,
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `cad_scad_evaluate error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "cad_scad_patch_params",
    "Non-destructively updates top-level OpenSCAD parameter assignments via CST patching and re-evaluates geometry metrics.",
    {
      source: z.string().describe("OpenSCAD source code or workspace-relative .scad file path"),
      overrides: z
        .record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
        .describe("Map of parameter name -> new literal value"),
    },
    withSandbox("cad_scad_patch_params", async (args) => {
      try {
        let currentSource = resolveSourceOrWorkspaceFile(args.source);
        const parser = await getScadParser();
        const patchReport: Array<{
          name: string;
          applied: boolean;
          locked?: boolean | undefined;
          lockReason?: string | undefined;
          oldValue?: string | undefined;
          newValue?: string | undefined;
        }> = [];

        for (const [varName, rawVal] of Object.entries(args.overrides)) {
          const tree = parser.parse(currentSource);
          if (!tree) {
            throw new Error(`Failed to parse OpenSCAD source while patching '${varName}'.`);
          }
          const rootNode = tree.rootNode as unknown as ScadCstNode;
          const valForPatcher: string | number = typeof rawVal === "boolean" ? (rawVal ? "true" : "false") : rawVal;
          const patched = ScadPatcher.patchVariable(currentSource, rootNode, varName, valForPatcher);
          if (!patched) {
            patchReport.push({ name: varName, applied: false, lockReason: `Variable '${varName}' not found.` });
            continue;
          }
          if (patched.locked) {
            patchReport.push({
              name: varName,
              applied: false,
              locked: true,
              lockReason: patched.lockReason,
            });
            continue;
          }
          currentSource = patched.updatedSource;
          patchReport.push({
            name: varName,
            applied: true,
            oldValue: patched.oldValue,
            newValue: patched.newValue,
          });
        }

        const evalRes = await parseAndEvaluateScad(currentSource);
        return jsonToolResult({
          patchedSource: currentSource,
          patchReport,
          parameters: evalRes.parameters.map((p) => ({ name: p.name, value: p.value, line: p.line })),
          diagnostics: evalRes.diagnostics,
          metrics: evalRes.metrics,
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `cad_scad_patch_params error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "cad_scad_render_views",
    "Evaluates OpenSCAD code and renders a multi-view orthographic/isometric SVG and/or PNG contact sheet with AABB dimension callouts and mesh quality metrics for visual self-critique.",
    {
      source: z.string().describe("OpenSCAD source code or workspace-relative .scad file path"),
      views: z
        .array(z.enum(["iso", "front", "back", "left", "right", "top"]))
        .optional()
        .describe("Orthographic views to include (default: ['iso','front','top','right'])"),
      width: z.number().int().min(120).max(1200).optional().describe("Panel width in px (default: 360)"),
      height: z.number().int().min(120).max(1200).optional().describe("Panel height in px (default: 300)"),
      showDimensions: z.boolean().optional().describe("Annotate AABB dimensions in each view (default: true)"),
      format: z.enum(["svg", "png", "both"]).optional().describe("Output format: 'svg' (default), 'png', or 'both'"),
    },
    withSandbox("cad_scad_render_views", async (args) => {
      try {
        const res = await parseAndEvaluateScad(args.source);
        const format = args.format ?? "svg";
        const requestedViews = args.views as OrthographicViewName[] | undefined;
        const svgRender =
          format === "svg" || format === "both"
            ? renderMeshOrthographicSvg(res.mesh, {
                views: requestedViews,
                width: args.width,
                height: args.height,
                showDimensions: args.showDimensions,
              })
            : undefined;
        const pngRes =
          format === "png" || format === "both"
            ? renderMeshOrthographicPng(res.mesh, {
                views: requestedViews,
                width: args.width,
                height: args.height,
                showDimensions: args.showDimensions,
              })
            : undefined;

        const metrics = svgRender?.metrics ?? pngRes?.metrics ?? res.metrics;
        const viewNames = svgRender
          ? Object.keys(svgRender.views)
          : requestedViews && requestedViews.length > 0
            ? [...requestedViews]
            : ["iso", "front", "top", "right"];

        const base = jsonToolResult({
          format,
          metrics,
          diagnostics: res.diagnostics,
          viewNames,
          ...(svgRender ? { svg: svgRender.svg } : {}),
          ...(pngRes ? { pngWidth: pngRes.width, pngHeight: pngRes.height } : {}),
        });
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" }> =
          [...base.content];

        if (pngRes) {
          content.push({
            type: "image" as const,
            data: pngRes.pngBase64,
            mimeType: "image/png",
          });
        }

        return { content, structuredContent: base.structuredContent };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `cad_scad_render_views error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "cad_scad_export",
    "Compiles validated OpenSCAD geometry into STEP AP214/AP242, ASCII STL, OpenUSD (.usda), or ISO 25422 3MF.",
    {
      source: z.string().describe("OpenSCAD source code or workspace-relative .scad file path"),
      format: z.enum(["step", "stl", "usd", "3mf"]).describe("Target export format"),
      name: z.string().optional().describe("Part/stage name (default: 'modelscript_part')"),
      outputPath: z.string().optional().describe("Optional workspace-relative path to write the exported artifact"),
    },
    withSandbox("cad_scad_export", async (args) => {
      try {
        const res = await parseAndEvaluateScad(args.source);
        if (!res.solid || res.metrics.triangleCount === 0) {
          throw new Error("No solid geometry generated from OpenSCAD source.");
        }
        const partName = args.name?.trim() || "modelscript_part";

        let payloadBytes: Uint8Array;
        let textContent: string | undefined;
        let encoding: "utf8" | "base64" = "utf8";

        switch (args.format) {
          case "step":
            textContent = compileToStep(res.solid);
            payloadBytes = new TextEncoder().encode(textContent);
            break;
          case "stl":
            textContent = exportMeshToAsciiStl(res.mesh, partName);
            payloadBytes = new TextEncoder().encode(textContent);
            break;
          case "usd":
            textContent = compileToUsd(res.solid, { stageName: partName });
            payloadBytes = new TextEncoder().encode(textContent);
            break;
          case "3mf":
            payloadBytes = buildThreeMfArchive(res.mesh, partName);
            encoding = "base64";
            break;
        }

        let writtenPath: string | undefined;
        if (args.outputPath) {
          const safeOut = resolveWorkspacePath(args.outputPath);
          fs.mkdirSync(path.dirname(safeOut), { recursive: true });
          fs.writeFileSync(safeOut, payloadBytes);
          writtenPath = safeOut;
        }

        const preview =
          textContent !== undefined
            ? textContent.slice(0, 4000)
            : Buffer.from(payloadBytes).toString("base64").slice(0, 4000);

        return jsonToolResult({
          format: args.format,
          name: partName,
          byteLength: payloadBytes.byteLength,
          encoding,
          writtenPath,
          metrics: res.metrics,
          content: args.outputPath ? undefined : preview,
          truncated: !args.outputPath && (textContent ? textContent.length > 4000 : payloadBytes.byteLength > 3000),
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `cad_scad_export error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "cad_scad_verify_dfm",
    "Verifies manufacturability (DFM) of OpenSCAD geometry: watertightness, 2-manifoldness, build-volume envelope fit, volume budget, and minimum wall/feature span.",
    {
      source: z.string().describe("OpenSCAD source code or workspace-relative .scad file path"),
      maxEnvelopeMm: z
        .tuple([z.number().positive(), z.number().positive(), z.number().positive()])
        .optional()
        .describe("Maximum [X, Y, Z] build envelope in mm"),
      minWallThicknessMm: z
        .number()
        .positive()
        .optional()
        .describe("Minimum acceptable bounding dimension / wall thickness in mm"),
      maxVolumeMm3: z.number().positive().optional().describe("Maximum material volume budget in mm^3"),
    },
    withSandbox("cad_scad_verify_dfm", async (args) => {
      try {
        const res = await parseAndEvaluateScad(args.source);
        const m = res.metrics;
        const checks: Array<{
          name: string;
          passed: boolean;
          actual: number | boolean | [number, number, number];
          limit: number | boolean | [number, number, number];
          detail: string;
        }> = [];

        checks.push({
          name: "non_empty_geometry",
          passed: m.triangleCount > 0,
          actual: m.triangleCount,
          limit: 1,
          detail: m.triangleCount > 0 ? `Generated ${m.triangleCount} triangles.` : "No triangles generated.",
        });

        checks.push({
          name: "watertight_mesh",
          passed: m.isWatertight,
          actual: m.isWatertight,
          limit: true,
          detail: m.isWatertight
            ? "Mesh is closed and watertight (0 boundary edges)."
            : `Mesh has ${m.boundaryEdgeCount} boundary edges.`,
        });

        checks.push({
          name: "manifold_mesh",
          passed: m.isManifold,
          actual: m.isManifold,
          limit: true,
          detail: m.isManifold
            ? "Mesh is 2-manifold (0 non-manifold edges)."
            : `Mesh has ${m.nonManifoldEdgeCount} non-manifold edges.`,
        });

        if (args.maxEnvelopeMm) {
          const [mx, my, mz] = args.maxEnvelopeMm;
          const [sx, sy, sz] = m.aabb.size;
          const fits = sx <= mx + 1e-6 && sy <= my + 1e-6 && sz <= mz + 1e-6;
          checks.push({
            name: "build_envelope_fit",
            passed: fits,
            actual: [Number(sx.toFixed(3)), Number(sy.toFixed(3)), Number(sz.toFixed(3))],
            limit: [mx, my, mz],
            detail: fits
              ? `Part fits inside [${mx}, ${my}, ${mz}] mm envelope.`
              : `Part [${sx.toFixed(2)}, ${sy.toFixed(2)}, ${sz.toFixed(2)}] mm exceeds envelope [${mx}, ${my}, ${mz}] mm.`,
          });
        }

        if (args.minWallThicknessMm !== undefined) {
          const minSpan = Math.min(m.aabb.size[0], m.aabb.size[1], m.aabb.size[2]);
          const ok = minSpan >= args.minWallThicknessMm - 1e-6;
          checks.push({
            name: "min_wall_thickness",
            passed: ok,
            actual: Number(minSpan.toFixed(3)),
            limit: args.minWallThicknessMm,
            detail: ok
              ? `Minimum bounding span (${minSpan.toFixed(2)} mm) >= ${args.minWallThicknessMm} mm.`
              : `Minimum bounding span (${minSpan.toFixed(2)} mm) < ${args.minWallThicknessMm} mm.`,
          });
        }

        if (args.maxVolumeMm3 !== undefined) {
          const ok = m.volume <= args.maxVolumeMm3 + 1e-6;
          checks.push({
            name: "volume_budget",
            passed: ok,
            actual: Number(m.volume.toFixed(3)),
            limit: args.maxVolumeMm3,
            detail: ok
              ? `Volume ${m.volume.toFixed(2)} mm^3 is within budget ${args.maxVolumeMm3} mm^3.`
              : `Volume ${m.volume.toFixed(2)} mm^3 exceeds budget ${args.maxVolumeMm3} mm^3.`,
          });
        }

        const passed = checks.every((c) => c.passed);
        return jsonToolResult({
          passed,
          checks,
          metrics: m,
          diagnosticErrorCount: res.diagnostics.filter((d) => d.severity === "error").length,
        });
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `cad_scad_verify_dfm error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  // ── Unified Differentiable SDF + Analytic STEP Kernel Command Bus ──────────
  server.tool(
    "cad_kernel_exec",
    "Execute a command on the bidirectional procedural+parametric AssemblyScript SDF & Analytic STEP kernel (load_source, set_param, pick_surface, drag_surface, add_feature, extract_mesh, compile_wgsl, export_step, export_stl, undo, redo).",
    {
      sessionId: z.string().optional().describe("Session ID (defaults to 'default')."),
      command: z
        .enum([
          "cad.load_source",
          "cad.get_source",
          "cad.set_param",
          "cad.get_params",
          "cad.pick_surface",
          "cad.drag_surface",
          "cad.add_feature",
          "cad.optimize_shape",
          "cad.extract_mesh",
          "cad.compile_wgsl",
          "cad.export_step",
          "cad.export_stl",
          "cad.undo",
          "cad.redo",
        ])
        .describe("Command ID on the CAD command bus."),
      payload: z.record(z.string(), z.unknown()).optional().describe("Command payload fields."),
      outputFile: z
        .string()
        .optional()
        .describe("Optional workspace-relative output path for STEP, STL, or WGSL artifacts."),
    },
    withSandbox("cad_kernel_exec", async (args) => {
      try {
        const bus = await getOrCreateKernelBus(args.sessionId ?? "default");
        const cmd = { ...(args.payload ?? {}), id: args.command } as CadCommand;
        const result = bus.execute(cmd);

        if (args.outputFile) {
          const absOut = resolveWorkspacePath(args.outputFile);
          fs.mkdirSync(path.dirname(absOut), { recursive: true });
          if (result.id === "cad.export_step" && result.step.stepText) {
            fs.writeFileSync(absOut, result.step.stepText, "utf8");
          } else if (result.id === "cad.export_stl") {
            fs.writeFileSync(absOut, result.stl.stlText, "utf8");
          } else if (result.id === "cad.compile_wgsl") {
            fs.writeFileSync(absOut, result.bundle.raymarchFragmentWgsl, "utf8");
          }
        }

        if (result.id === "cad.extract_mesh") {
          return jsonToolResult({
            id: result.id,
            stats: result.mesh.stats,
            vertexFloatCount: result.mesh.vertices.length,
            indexCount: result.mesh.indices.length,
          });
        }
        if (result.id === "cad.export_step") {
          return jsonToolResult({
            id: result.id,
            ok: result.step.ok,
            track: result.step.track,
            entityCount: result.step.entityCount,
            nonAnalyticFeatures: result.step.nonAnalyticFeatures,
            byteLength: result.step.stepText ? Buffer.byteLength(result.step.stepText, "utf8") : 0,
            outputFile: args.outputFile,
          });
        }
        if (result.id === "cad.export_stl") {
          return jsonToolResult({
            id: result.id,
            stats: result.stl.stats,
            byteLength: Buffer.byteLength(result.stl.stlText, "utf8"),
            outputFile: args.outputFile,
          });
        }

        return jsonToolResult(result);
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `cad_kernel_exec error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}
