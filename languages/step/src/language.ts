// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  CstUnparser,
  def,
  field,
  language,
  optional,
  ref,
  repeat,
  repeat1,
  semanticToken,
  seq,
  type SyntaxNode,
} from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import {
  getStepAssemblyModel,
  getStepMeshes,
  indexStepDocument,
  indexStepFileSync,
  type OcctMesh,
} from "./indexing.js";
import { stepPolyglotConfig } from "./tgg/index.js";

interface StepActionContext {
  uri?: string | undefined;
  documentText?: string | undefined;
  parserService?:
    | {
        getServerDistBase?: () => string;
      }
    | undefined;
  documents?:
    | {
        get?: (uri: string) => { getText(): string } | undefined;
      }
    | undefined;
  documentManager?:
    | {
        documentTrees?: Map<string, { text?: string | undefined }> | undefined;
      }
    | undefined;
  sharedFs?:
    | {
        read?: (uri: string) => Promise<string>;
      }
    | undefined;
  workspaceManager?:
    | {
        unifiedWorkspace?: UnifiedWorkspace | undefined;
      }
    | undefined;
}

export interface StepSerializedMesh {
  id: number;
  name: string;
  type: string;
  color: [number, number, number] | number[];
  vertices: number[];
  normals: number[];
  indices: number[];
}

/**
 * Language definition for STEP ISO 10303-21 Clear Text Encoding of the Exchange Structure
 * (`.step`, `.stp`, `.p21`), providing the native GLR grammar, 3D CAD viewer & CAE discretization
 * actions (MultiBody, FEA `.inp`, CFD `.su2`), MCP tools, and polyglot TGG rules with SysML v2 and Modelica.
 */
export const stepLanguage = language({
  name: "step",
  maturity: "beta",
  fileExtensions: [".step", ".stp", ".p21"],
  indexing: {
    indexFile: indexStepFileSync,
  },
  ui: {
    panels: [
      {
        id: "stepPanel",
        viewType: "modelscript.step.stepPanel",
        title: "STEP Assembly & PMI",
        shortTitle: "STEP",
        selector: ["*.step", "*.stp", "*.p21"],
        entry: "./src/ui/StepPanel.tsx",
        exportName: "StepPanel",
        targets: ["vscode", "editor", "artifact"],
        artifactViewTypes: ["step", "step-assembly"],
      },
    ],
    toolbarButtons: [
      {
        id: "openCadViewer",
        label: "Open 3D CAD Viewer",
        shortLabel: "Open 3D",
        tooltip: "Open 3D CAD Viewer",
        icon: "open-preview",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        actionId: "open_cad_viewer",
      },
      {
        id: "generateMultibody",
        label: "Translate CAD Assembly to Modelica MultiBody",
        shortLabel: "Translate CAD",
        tooltip: "Translate CAD Assembly to Modelica MultiBody",
        icon: "tools",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        actionId: "generate_multibody",
      },
      {
        id: "generateFeaMesh",
        label: "Discretize CAD to FEA Mesh (.inp)",
        shortLabel: "Discretize CAD",
        tooltip: "Discretize CAD to FEA Mesh (.inp)",
        icon: "layers",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        actionId: "generate_fea_mesh",
      },
      {
        id: "generateCfdMesh",
        label: "Discretize CAD to CFD Mesh (.su2)",
        shortLabel: "Discretize CAD",
        tooltip: "Discretize CAD to CFD Mesh (.su2)",
        icon: "layers",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "generate_cfd_mesh",
      },
      {
        id: "createFeaSetup",
        label: "Create FEA Simulation Study (.fea.mo)",
        shortLabel: "Create FEA",
        tooltip: "Create FEA Simulation Study (.fea.mo)",
        icon: "file-code",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 50,
        actionId: "create_fea_setup",
      },
      {
        id: "createCfdSetup",
        label: "Create CFD Simulation Study (.cfd.mo)",
        shortLabel: "Create CFD",
        tooltip: "Create CFD Simulation Study (.cfd.mo)",
        icon: "file-code",
        views: ["3d", "code"],
        targets: ["editor"],
        placement: "overflow",
        order: 60,
        actionId: "create_cfd_setup",
      },
    ],
  },

  // Bi-directional source writeback for updating quoted string parameters in STEP entity records
  writeback: (ctx) => {
    const { entry, fullText, newValue, rootCst } = ctx;
    const startOffset = entry?.startOffset;
    const endOffset = entry?.endOffset;
    const cleanVal = newValue.replace(/^'|'$/g, "").replace(/'/g, "''");
    const cstRoot = ((rootCst as { rootNode?: SyntaxNode } | undefined)?.rootNode ?? rootCst) as SyntaxNode | undefined;

    // 1. Canonical CST string literal replacement when CST is available
    if (cstRoot && startOffset != null && endOffset != null && endOffset > startOffset) {
      const targetNode = cstRoot.descendantForIndex?.(startOffset, endOffset);
      if (targetNode) {
        const stack: SyntaxNode[] = [targetNode];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          const t = (cur.type || "").toLowerCase();
          if (cur.startIndex >= startOffset && cur.endIndex <= endOffset && t.includes("string")) {
            const raw = fullText.slice(cur.startIndex, cur.endIndex);
            if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
              return { startOffset: cur.startIndex + 1, endOffset: cur.endIndex - 1, newText: cleanVal };
            }
          }
          const children = cur.children ?? [];
          for (let i = children.length - 1; i >= 0; i--) {
            stack.push(children[i]!);
          }
        }
      }
      const cstPatch = CstUnparser.patchWritebackValue(fullText, cstRoot, entry, `'${cleanVal}'`, {
        valueFields: ["value", "name", "label"],
      });
      if (cstPatch) {
        return { startOffset: cstPatch.startIndex, endOffset: cstPatch.endIndex, newText: cstPatch.text };
      }
    }

    // 2. Fallback when rootCst is not provided
    if (startOffset != null && endOffset != null && endOffset > startOffset) {
      const declText = fullText.substring(startOffset, endOffset);
      // E.g. #10 = PRODUCT('DroneBody', ...) with ISO 10303-21 '' quote escaping
      const strMatch = declText.match(/'((?:[^']|'')*)'/);
      if (strMatch && strMatch.index !== undefined) {
        const valStartOffset = startOffset + strMatch.index + 1;
        const valEndOffset = valStartOffset + strMatch[1]!.length;
        return { startOffset: valStartOffset, endOffset: valEndOffset, newText: cleanVal };
      }
    }
    return null;
  },

  // IDE and AI agent actions for 3D visualization, Modelica MultiBody synthesis, and FEA/CFD mesh generation
  actions: [
    {
      id: "open_cad_viewer",
      title: "Open 3D CAD Viewer",
      description: "Opens the interactive 3D WebGL assembly and solid geometry viewer.",
      category: "query",
      execute: async (
        rawCtx: import("@modelscript/dsl/dsl/action-types.js").ActionExecutionContext,
        params: { documentText?: string | undefined; uri?: string | undefined },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const targetUri = params?.uri || ctx.uri;
        const meshes = [...getStepMeshes(ctx.workspaceManager?.unifiedWorkspace, targetUri)];
        return {
          success: true,
          uri: targetUri,
          meshCount: meshes.length,
          meshes,
        };
      },
      ui: {
        editorTitle: {
          icon: "$(package)",
          group: "navigation@0",
        },
        explorerContextMenu: {
          group: "modelscript_cae@0",
        },
        languageModelTool: {
          name: "step_open_cad_viewer",
          displayName: "Open 3D CAD Viewer",
          modelDescription: "Opens the interactive 3D WebGL assembly and solid geometry viewer.",
        },
      },
    },
    {
      id: "generate_multibody",
      title: "Translate CAD Assembly to Modelica MultiBody",
      description: "Extracts kinematic joints and mass properties to generate a Modelica MultiBody simulation model.",
      category: "transform",
      execute: async (
        rawCtx: import("@modelscript/dsl/dsl/action-types.js").ActionExecutionContext,
        params: { documentText?: string | undefined; uri?: string | undefined },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const targetUri = params?.uri || ctx.uri;
        const filename = targetUri ? targetUri.split("/").pop() || "assembly" : "assembly";
        const name = filename.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_");
        const stepText =
          params?.documentText ??
          ctx.documentText ??
          (targetUri ? ctx.documents?.get?.(targetUri)?.getText?.() : undefined) ??
          "";
        const { extractStepAssembly } = await import("./assembly-extractor.js");
        const assembly =
          (stepText ? extractStepAssembly(stepText) : undefined) ??
          getStepAssemblyModel(ctx.workspaceManager?.unifiedWorkspace, targetUri);

        const bodyLines: string[] = ["  inner Modelica.Mechanics.MultiBody.World world;"];
        const eqLines: string[] = [];
        const partIdToSafeName = new Map<string, string>();
        const safeNames: string[] = [];

        if (assembly && (assembly.parts.size > 0 || assembly.joints.length > 0)) {
          const defaultMass = assembly.massProperties.values().next().value?.mass ?? 1.0;
          let idx = 0;
          for (const [, part] of assembly.parts) {
            const safeName = part.name.replace(/[^a-zA-Z0-9_]/g, "_") || `body_${idx + 1}`;
            partIdToSafeName.set(part.id, safeName);
            safeNames.push(safeName);
            const partProps = assembly.massProperties.get(part.id);
            const partMass =
              partProps?.mass ?? (idx === 0 ? defaultMass : Math.max(0.1, defaultMass / assembly.parts.size));
            const edge = assembly.edges.find((e) => e.childPartId === part.id) ?? assembly.edges[idx];
            const loc = edge?.placement?.location ?? partProps?.centerOfMass ?? [0, 0, 0];
            bodyLines.push(
              `  Parts.BodyBox ${safeName}(r = {${loc[0]}, ${loc[1]}, ${loc[2]}}, m = ${partMass.toFixed(4)}) "${part.name}";`,
            );
            idx++;
          }
          if (safeNames.length === 0) {
            const fallbackBody = `${name}_body`;
            safeNames.push(fallbackBody);
            bodyLines.push(`  Parts.BodyBox ${fallbackBody}(r = {0, 0, 0}, m = ${defaultMass.toFixed(4)}) "${name}";`);
          }

          const connectedChildren = new Set<string>();
          for (let jIdx = 0; jIdx < assembly.joints.length; jIdx++) {
            const j = assembly.joints[jIdx]!;
            const jName = `joint_${jIdx + 1}`;
            const jClass = j.type === "prismatic" ? "Prismatic" : j.type === "spherical" ? "Spherical" : "Revolute";
            bodyLines.push(
              `  Joints.${jClass} ${jName}(n = {${j.axis[0]}, ${j.axis[1]}, ${j.axis[2]}}) "${j.type} joint";`,
            );
            const nameA = partIdToSafeName.get(j.partA) ?? safeNames[0]!;
            const nameB = partIdToSafeName.get(j.partB) ?? safeNames[Math.min(1, safeNames.length - 1)]!;
            eqLines.push(`  connect(${nameA}.frame_b, ${jName}.frame_a);`);
            eqLines.push(`  connect(${jName}.frame_b, ${nameB}.frame_a);`);
            connectedChildren.add(nameB);
          }

          let offsetIdx = 1;
          for (const edge of assembly.edges) {
            const nameA = partIdToSafeName.get(edge.parentPartId);
            const nameB = partIdToSafeName.get(edge.childPartId);
            if (!nameA || !nameB || connectedChildren.has(nameB)) continue;
            const offName = `offset_${offsetIdx++}`;
            const loc = edge.placement?.location ?? [0, 0, 0];
            bodyLines.push(`  Parts.FixedTranslation ${offName}(r = {${loc[0]}, ${loc[1]}, ${loc[2]}});`);
            eqLines.push(`  connect(${nameA}.frame_b, ${offName}.frame_a);`);
            eqLines.push(`  connect(${offName}.frame_b, ${nameB}.frame_a);`);
            connectedChildren.add(nameB);
          }

          const roots = safeNames.filter((n) => !connectedChildren.has(n));
          const rootBody = roots[0] ?? safeNames[0]!;
          eqLines.unshift(`  connect(world.frame_b, ${rootBody}.frame_a);`);
        } else {
          // Extract solid brep / shell names and bounding box volume directly from STEP text
          const lengthScale = /SI_UNIT\s*\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)/i.test(stepText) ? 1e-3 : 1.0;
          const brepRegex = /(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS|CLOSED_SHELL)\s*\(\s*'([^']*)'/gi;
          const solidNames: string[] = [];
          let bm: RegExpExecArray | null;
          while ((bm = brepRegex.exec(stepText)) !== null) {
            if (bm[1] && !solidNames.includes(bm[1])) solidNames.push(bm[1]);
          }
          const ptRegex =
            /CARTESIAN_POINT\s*\(\s*'[^']*'\s*,\s*\(\s*([-+\d.eE]+)\s*,\s*([-+\d.eE]+)\s*,\s*([-+\d.eE]+)\s*\)/gi;
          let minX = Infinity,
            minY = Infinity,
            minZ = Infinity;
          let maxX = -Infinity,
            maxY = -Infinity,
            maxZ = -Infinity;
          let ptCount = 0;
          let pm: RegExpExecArray | null;
          while ((pm = ptRegex.exec(stepText)) !== null) {
            const x = parseFloat(pm[1]!) * lengthScale,
              y = parseFloat(pm[2]!) * lengthScale,
              z = parseFloat(pm[3]!) * lengthScale;
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (z < minZ) minZ = z;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            if (z > maxZ) maxZ = z;
            ptCount++;
          }
          const dx = ptCount >= 2 ? Math.max(maxX - minX, 0.01) : 0.1;
          const dy = ptCount >= 2 ? Math.max(maxY - minY, 0.01) : 0.1;
          const dz = ptCount >= 2 ? Math.max(maxZ - minZ, 0.01) : 0.1;
          const estMass = Math.max(0.01, Number((dx * dy * dz * 2700.0).toFixed(4)));
          if (solidNames.length > 0) {
            const perSolidMass = Math.max(0.01, estMass / solidNames.length);
            solidNames.forEach((sName, sIdx) => {
              const safe = sName.replace(/[^a-zA-Z0-9_]/g, "_") || `solid_${sIdx + 1}`;
              safeNames.push(safe);
              bodyLines.push(
                `  Parts.BodyBox ${safe}(r = {${dx.toFixed(4)}, 0, 0}, m = ${perSolidMass.toFixed(4)}) "${sName}";`,
              );
              if (sIdx === 0) {
                eqLines.push(`  connect(world.frame_b, ${safe}.frame_a);`);
              } else {
                eqLines.push(`  connect(${safeNames[sIdx - 1]!}.frame_b, ${safe}.frame_a);`);
              }
            });
          } else {
            const fallbackBody = `${name}_body`;
            bodyLines.push(
              `  Parts.BodyBox ${fallbackBody}(r = {${dx.toFixed(4)}, ${dy.toFixed(4)}, ${dz.toFixed(4)}}, m = ${estMass.toFixed(4)}) "${name}";`,
            );
            eqLines.push(`  connect(world.frame_b, ${fallbackBody}.frame_a);`);
          }
        }

        const moCode = `model ${name}_MultiBody "Modelica MultiBody assembly translated from STEP CAD"\n  import Modelica.Mechanics.MultiBody.Parts;\n  import Modelica.Mechanics.MultiBody.Joints;\n\n${bodyLines.join("\n")}\nequation\n${eqLines.join("\n")}\nend ${name}_MultiBody;\n`;
        return {
          success: true,
          uri: targetUri,
          name: `${name}_MultiBody`,
          source: moCode,
        };
      },
      ui: {
        editorTitle: {
          icon: "$(symbol-structure)",
          group: "navigation@2",
        },
        editorContextMenu: {
          group: "2_transform@1",
        },
        explorerContextMenu: {
          group: "modelscript_cae@1",
        },
        languageModelTool: {
          name: "step_to_multibody",
          displayName: "Translate STEP to Modelica MultiBody",
          modelDescription: "Translates STEP geometry entities into Modelica MultiBody kinematic frames.",
        },
      },
    },
    {
      id: "generate_fea_mesh",
      title: "Discretize CAD to FEA Mesh (.inp)",
      description: "Discretizes 3D CAD boundary surfaces and volumes into an FEA hexahedral/tetrahedral mesh deck.",
      category: "transform",
      execute: async (
        rawCtx: import("@modelscript/dsl/dsl/action-types.js").ActionExecutionContext,
        params: {
          documentText?: string | undefined;
          uri?: string | undefined;
          elementType?: "C3D4" | "C3D8" | undefined;
          segments?: number | undefined;
          layers?: number | undefined;
        },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const targetUri = params?.uri || ctx.uri;
        const filename = targetUri ? targetUri.split("/").pop() || "part" : "part";
        const baseName = filename.replace(/\.[^/.]+$/, "");
        const stepText =
          params?.documentText ??
          ctx.documentText ??
          (targetUri ? ctx.documents?.get?.(targetUri)?.getText?.() : undefined) ??
          "";
        const { generateConformingStepMesh } = await import("./cae-mesher.js");
        const meshRes = await generateConformingStepMesh(stepText, {
          filename,
          baseName,
          elementType: params?.elementType,
          segments: params?.segments,
          layers: params?.layers,
        });

        return {
          success: true,
          uri: targetUri,
          deckText: meshRes.inpDeck,
          elementType: meshRes.elementType,
          nodeCount: meshRes.nodes.length,
          elementCount: meshRes.elementType === "C3D4" ? meshRes.tetrahedra.length : meshRes.hexahedra.length,
          boundaryPatches: meshRes.boundaryPatches.map((p) => ({
            name: p.name,
            faceId: p.faceId,
            surfaceType: p.surfaceType,
            area: p.area,
            nodeCount: p.nodeIds.length,
            elementCount: p.elementIds.length,
          })),
          totalVolume: meshRes.totalVolume,
          totalSurfaceArea: meshRes.totalSurfaceArea,
          suggestedFilename: `${baseName}_mesh.inp`,
        };
      },
      ui: {
        editorContextMenu: {
          group: "2_transform@2",
        },
        explorerContextMenu: {
          group: "modelscript_cae@2",
        },
        languageModelTool: {
          name: "step_discretize_fea",
          displayName: "Discretize CAD to FEA Mesh",
          modelDescription: "Discretizes 3D CAD geometry into an FEA mesh deck (.inp).",
        },
      },
    },
    {
      id: "generate_cfd_mesh",
      title: "Discretize CAD to CFD Mesh (.su2)",
      description: "Generates aerodynamic surface and volume computational meshes for SU2 CFD analysis.",
      category: "transform",
      execute: async (
        rawCtx: import("@modelscript/dsl/dsl/action-types.js").ActionExecutionContext,
        params: {
          documentText?: string | undefined;
          uri?: string | undefined;
          segments?: number | undefined;
          layers?: number | undefined;
        },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const targetUri = params?.uri || ctx.uri;
        const filename = targetUri ? targetUri.split("/").pop() || "body" : "body";
        const baseName = filename.replace(/\.[^/.]+$/, "");
        const stepText =
          params?.documentText ??
          ctx.documentText ??
          (targetUri ? ctx.documents?.get?.(targetUri)?.getText?.() : undefined) ??
          "";
        const { generateConformingStepMesh } = await import("./cae-mesher.js");
        const meshRes = await generateConformingStepMesh(stepText, {
          filename,
          baseName,
          segments: params?.segments,
          layers: params?.layers,
        });

        return {
          success: true,
          uri: targetUri,
          meshText: meshRes.su2Mesh,
          configText: meshRes.su2Config,
          nodeCount: meshRes.nodes.length,
          elementCount: meshRes.tetrahedra.length > 0 ? meshRes.tetrahedra.length : meshRes.hexahedra.length,
          boundaryPatches: meshRes.boundaryPatches.map((p) => ({
            name: p.name,
            faceId: p.faceId,
            surfaceType: p.surfaceType,
            area: p.area,
            triangleCount: p.triangles.length,
          })),
          totalVolume: meshRes.totalVolume,
          totalSurfaceArea: meshRes.totalSurfaceArea,
          suggestedFilename: `${baseName}_mesh.su2`,
        };
      },
      ui: {
        editorContextMenu: {
          group: "2_transform@3",
        },
        explorerContextMenu: {
          group: "modelscript_cae@3",
        },
        languageModelTool: {
          name: "step_discretize_cfd",
          displayName: "Discretize CAD to CFD Mesh",
          modelDescription: "Discretizes CAD geometry into an SU2 CFD volume mesh (.su2).",
        },
      },
    },
    {
      id: "create_fea_setup",
      title: "Create FEA Simulation Study (.fea.mo)",
      category: "transform",
      description: "Scaffolds a Modelica static structural FEA study targeting this CAD model.",
      execute: async (
        rawCtx: import("@modelscript/dsl/dsl/action-types.js").ActionExecutionContext,
        params: { documentText?: string | undefined; uri?: string | undefined },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const targetUri = params?.uri || ctx.uri;
        const filename = targetUri ? targetUri.split("/").pop() || "study" : "study";
        const baseName = filename.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_");
        const stepText =
          params?.documentText ??
          ctx.documentText ??
          (targetUri ? ctx.documents?.get?.(targetUri)?.getText?.() : undefined) ??
          "";
        const { extractStepAssemblyWithMass } = await import("./assembly-extractor.js");
        const { generateConformingStepMesh } = await import("./cae-mesher.js");
        const assembly = stepText ? await extractStepAssemblyWithMass(stepText) : undefined;
        const firstMassProps = assembly?.massProperties.values().next().value;
        const meshRes = await generateConformingStepMesh(stepText, { filename, baseName });

        const spanL = meshRes.characteristicLength;
        const massKg = firstMassProps?.mass ?? Number(meshRes.massProperties.mass.toFixed(6));
        const sectionModulus = meshRes.sectionModulus;
        const estimatedStressPa = meshRes.estimatedStressPa;
        const yieldLimitPa = 250.0e6;

        const moText = `model ${baseName}_FEA "FEA Structural Study for ${filename}"\n  parameter Real m = ${massKg} "Structural mass derived from STEP CAD [kg]";\n  parameter Real V = ${Number(meshRes.totalVolume.toFixed(8))} "B-Rep polyhedral volume [m³]";\n  parameter Real A_surf = ${Number(meshRes.totalSurfaceArea.toFixed(6))} "B-Rep surface area [m²]";\n  parameter Real Z_sec = ${Number(sectionModulus.toExponential(4))} "B-Rep elastic section modulus [m³]";\n  parameter Real span = ${spanL.toFixed(4)} "Characteristic span [m]";\n  parameter Real maxStress = ${estimatedStressPa} "Estimated max von Mises stress [Pa]";\n  parameter Real yieldLimit = ${yieldLimitPa} "Yield strength limit [Pa]";\n  Boolean isSafe = maxStress <= yieldLimit;\nend ${baseName}_FEA;\n`;
        return {
          success: true,
          uri: targetUri,
          source: moText,
          massKg,
          volume: meshRes.totalVolume,
          surfaceArea: meshRes.totalSurfaceArea,
          sectionModulus,
          estimatedStressPa,
          suggestedFilename: `${baseName}.fea.mo`,
        };
      },
      ui: {
        explorerContextMenu: {
          group: "modelscript_cae@4",
        },
      },
    },
    {
      id: "create_cfd_setup",
      title: "Create CFD Simulation Study (.cfd.mo)",
      category: "transform",
      description: "Scaffolds a Modelica steady-state CFD study targeting this CAD model.",
      execute: async (
        rawCtx: import("@modelscript/dsl/dsl/action-types.js").ActionExecutionContext,
        params: { documentText?: string | undefined; uri?: string | undefined },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const targetUri = params?.uri || ctx.uri;
        const filename = targetUri ? targetUri.split("/").pop() || "study" : "study";
        const baseName = filename.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_");
        const stepText =
          params?.documentText ??
          ctx.documentText ??
          (targetUri ? ctx.documents?.get?.(targetUri)?.getText?.() : undefined) ??
          "";
        const { generateConformingStepMesh } = await import("./cae-mesher.js");
        const meshRes = await generateConformingStepMesh(stepText, { filename, baseName });

        const refArea = Number(meshRes.crossSectionArea.yz.toFixed(6));
        const wettedArea = Number(meshRes.totalSurfaceArea.toFixed(6));
        const dx = meshRes.characteristicLength;
        const estCd = meshRes.estimatedDragCoeff;

        const moText = `model ${baseName}_CFD "CFD Aerodynamic Study for ${filename}"\n  parameter Real Cd = ${estCd} "Estimated drag coefficient from B-Rep wetted area and fineness ratio";\n  parameter Real A_ref = ${refArea} "Projected frontal cross-section area from B-Rep [m²]";\n  parameter Real A_wet = ${wettedArea} "Total wetted B-Rep surface area [m²]";\n  parameter Real L_ref = ${dx.toFixed(4)} "Characteristic streamwise length [m]";\nend ${baseName}_CFD;\n`;
        return {
          success: true,
          uri: targetUri,
          source: moText,
          crossSectionArea: refArea,
          wettedArea,
          characteristicLength: dx,
          estimatedDragCoeff: estCd,
          suggestedFilename: `${baseName}.cfd.mo`,
        };
      },
      ui: {
        explorerContextMenu: {
          group: "modelscript_cae@5",
        },
      },
    },
  ],

  // MCP server tools for STEP entity extraction and Modelica MultiBody conversion
  mcp: {
    serverName: "step-mcp",
    serverVersion: "1.0.0",
    tools: [
      {
        name: "step_extract_entities",
        description: "Extracts CAD product entities and shape representations from a STEP Part 21 file.",
        category: "ast",
        inputSchema: {
          path: { type: "string", description: "Path to .step / .stp file", required: true },
        },
      },
      {
        name: "step_to_multibody",
        description: "Translates STEP geometry entities into Modelica MultiBody kinematic frames.",
        category: "transformation",
        inputSchema: {
          path: { type: "string", description: "Path to .step / .stp file", required: true },
        },
      },
    ],
  },

  // Polyglot Triple Graph Grammar (TGG) rules linking STEP products, properties, placements, and joints to SysML v2 and Modelica
  polyglot: stepPolyglotConfig,

  lsp: {
    fileExtensions: [".step", ".stp", ".p21"],
    icons: {
      light: "./assets/step/icon-light.png",
      dark: "./assets/step/icon-dark.png",
    },
    handlers: {
      // LSP request handler that maps a STEP assembly into a Modelica MultiBody model
      "modelscript/generateMultiBody": async (
        rawCtx: import("@modelscript/dsl").LanguageRequestContext,
        params: { uri: string },
      ) => {
        const ctx = rawCtx as StepActionContext;
        const model = getStepAssemblyModel(ctx.workspaceManager?.unifiedWorkspace, params.uri);
        if (!model) {
          throw new Error(`No STEP assembly found for ${params.uri}`);
        }

        const filename = params.uri.split("/").pop() || "Assembly";
        const baseName = filename.replace(/\.[^/.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_");

        const { mapStepToMultiBody } = await import("./step-multibody-mapper.js");
        const { generateMultiBodyModelica } = await import("@modelscript/modelica");

        const multiBodyDescriptor = mapStepToMultiBody(baseName, model);
        const modelicaSource = generateMultiBodyModelica(multiBodyDescriptor, params.uri);

        return { source: modelicaSource, name: baseName };
      },
      // LSP request handler that returns triangulated 3D WebGL meshes via OCCT or B-Rep loop fallback
      "modelscript/getStepMeshes": async (
        rawCtx: import("@modelscript/dsl").LanguageRequestContext,
        params: { uri: string; documentText?: string | undefined },
      ): Promise<StepSerializedMesh[]> => {
        const ctx = rawCtx as StepActionContext;
        const unifiedWs = ctx.workspaceManager?.unifiedWorkspace;
        let targetUri = params.uri;
        if (!/\.(step|stp|p21)$/i.test(targetUri)) {
          const unifiedIdx = unifiedWs?.getIndex?.();
          if (unifiedIdx) {
            for (const [, entry] of unifiedIdx.symbols) {
              if (
                entry.ruleName === "step_product" &&
                entry.resourceId &&
                /\.(step|stp|p21)$/i.test(entry.resourceId)
              ) {
                targetUri = entry.resourceId;
                break;
              }
            }
          }
        }

        let meshes: OcctMesh[] = [...getStepMeshes(unifiedWs, targetUri)];
        let unifiedIndex = unifiedWs?.getIndex?.();

        let stepSourceText = params?.documentText || ctx.documentManager?.documentTrees?.get(targetUri)?.text;
        if (!stepSourceText && ctx.documents?.get) {
          stepSourceText = ctx.documents.get(targetUri)?.getText();
        }
        if (!stepSourceText) {
          try {
            stepSourceText = await ctx.sharedFs?.read?.(targetUri);
          } catch {}
        }

        const serverDistBase =
          ctx.parserService?.getServerDistBase?.() ||
          (globalThis as { serverDistBase?: string | undefined }).serverDistBase ||
          null;
        const cachedSourceText = unifiedWs?.getParsedModel<string>(targetUri, "meshesSourceText");
        if (unifiedWs && stepSourceText && (meshes.length === 0 || cachedSourceText !== stepSourceText)) {
          try {
            await indexStepDocument(
              unifiedWs,
              targetUri,
              stepSourceText,
              serverDistBase ? { serverDistBase } : undefined,
            );
            meshes = [...getStepMeshes(unifiedWs, targetUri)];
            unifiedIndex = unifiedWs.getIndex?.();
          } catch {}
        }

        if (meshes.length === 0 && stepSourceText) {
          try {
            const { tessellateStepWithOcct } = await import("./occt-tessellator.js");
            const stepMesh = await tessellateStepWithOcct(
              stepSourceText,
              serverDistBase ? { serverDistBase } : undefined,
            );
            if (stepMesh.triangleCount > 0) {
              const targets = stepMesh.solids.length > 0 ? stepMesh.solids : [stepMesh];
              meshes = targets.map((s) => ({
                name: s.name,
                color: s.color,
                fromOcct: true,
                attributes: { position: { array: s.vertices }, normal: { array: s.normals } },
                index: { array: s.indices },
              }));
            }
          } catch {}
        }

        const resolvedStepText =
          stepSourceText || unifiedWs?.getParsedModel<string>(targetUri, "meshesSourceText") || "";
        const stepUnit = /\bSI_UNIT\s*\(\s*\$\s*,\s*\.METRE\.\s*\)/i.test(resolvedStepText) ? "m" : "mm";

        return meshes.map((mesh: OcctMesh, idx: number) => {
          const rawName = mesh.name || `Mesh_${idx}`;
          let displayName = rawName;
          let type = "Face";
          if (unifiedIndex) {
            const normTarget = targetUri.replace(":///", ":/");
            for (const [, entry] of unifiedIndex.symbols) {
              const normResource = (entry.resourceId || "").replace(":///", ":/");
              if (normResource === normTarget && entry.name === rawName && entry.ruleName === "step_shape") {
                displayName = entry.name;
                type = (entry.metadata as { stepType?: string } | undefined)?.stepType ?? "NamedShape";
                break;
              }
            }
          }

          const posArr = mesh.attributes?.position?.array || [];
          const normArr = mesh.attributes?.normal?.array || [];
          const idxArr = mesh.index?.array || [];

          return {
            id: idx,
            name: displayName,
            type,
            unit: stepUnit,
            fromOcct: Boolean(mesh.fromOcct),
            color: mesh.color || [0.8, 0.8, 0.8],
            vertices: Array.isArray(posArr) ? posArr : Array.from(posArr),
            normals: Array.isArray(normArr) ? normArr : Array.from(normArr),
            indices: Array.isArray(idxArr) ? idxArr : Array.from(idxArr),
          };
        });
      },
    },
  },

  extras: ($) => [/\s/, semanticToken("comment", $["BLOCK_COMMENT"]!)],

  rules: {
    // Top-level structure (ISO 10303-21 Ed. 2 & Ed. 3)
    StepFile: ($) =>
      seq(
        $["HeaderSection"]!,
        repeat(choice($["AnchorSection"]!, $["ReferenceSection"]!, $["DataSection"]!, $["SignatureSection"]!)),
        $["Trailer"]!,
      ),

    Trailer: () => semanticToken("keyword", "END-ISO-10303-21;"),

    // Header Section
    HeaderSection: ($) =>
      seq(
        semanticToken("keyword", "ISO-10303-21;"),
        semanticToken("keyword", "HEADER;"),
        repeat(field("headerEntity", $["HeaderEntity"]!)),
        semanticToken("keyword", "ENDSEC;"),
      ),

    HeaderEntity: ($) =>
      def({
        syntax: seq(
          field("keyword", semanticToken("function", $["KEYWORD"]!)),
          "(",
          field("parameters", $["ParameterList"]!),
          ")",
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "HeaderEntity",
          name: self["keyword"] ?? "",
        }),
      }),

    // ISO 10303-21 Ed. 3 Anchor Section
    AnchorSection: ($) =>
      seq(
        semanticToken("keyword", "ANCHOR"),
        ";",
        repeat(field("anchor", $["AnchorItem"]!)),
        semanticToken("keyword", "ENDSEC;"),
      ),

    AnchorItem: ($) =>
      seq(
        field("anchorName", semanticToken("namespace", $["URI_REFERENCE"]!, ["declaration"])),
        semanticToken("operator", "="),
        field("item", choice($["_Parameter"]!, $["URI_REFERENCE"]!)),
        repeat(seq("{", $["AnchorTag"]!, "}")),
        ";",
      ),

    AnchorTag: ($) =>
      seq($["URI_REFERENCE"]!, semanticToken("operator", ":"), choice($["_Parameter"]!, $["URI_REFERENCE"]!)),

    // ISO 10303-21 Ed. 3 Reference Section
    ReferenceSection: ($) =>
      seq(
        semanticToken("keyword", "REFERENCE"),
        ";",
        repeat(field("reference", $["ReferenceItem"]!)),
        semanticToken("keyword", "ENDSEC;"),
      ),

    ReferenceItem: ($) =>
      def({
        syntax: seq(
          field(
            "id",
            semanticToken("variable", choice($["ENTITY_INSTANCE_NAME"]!, $["VALUE_INSTANCE_NAME"]!), ["declaration"]),
          ),
          semanticToken("operator", "="),
          field("resource", $["URI_REFERENCE"]!),
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Entity",
          name: self["id"] ?? "",
          exports: [self["id"] ?? ""],
          attributes: {
            entityType: "EXTERNAL_REFERENCE",
          },
        }),
      }),

    // ISO 10303-21 Ed. 3 Signature Section
    SignatureSection: ($) => {
      const sigItem = choice(
        $["STRING"]!,
        $["BINARY"]!,
        $["KEYWORD"]!,
        $["INTEGER"]!,
        $["SIGNATURE_BASE64"]!,
        $["EntityInstance"]!,
      );
      return seq(
        semanticToken("keyword", "SIGNATURE"),
        choice(seq(";", repeat(seq(sigItem, optional(";")))), repeat1(seq(sigItem, optional(";")))),
        semanticToken("keyword", "ENDSEC;"),
      );
    },

    // Data Section
    DataSection: ($) =>
      def({
        syntax: seq(
          semanticToken("keyword", "DATA"),
          optional(seq("(", field("scopeName", $["STRING"]!), ")")),
          ";",
          repeat(field("entity", $["EntityInstance"]!)),
          semanticToken("keyword", "ENDSEC;"),
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "DataSection",
          name: self["scopeName"] || "DATA",
          exports: [self["scopeName"] ?? ""],
        }),
      }),

    // Entity Instance
    EntityInstance: ($) =>
      def({
        syntax: seq(
          field("id", semanticToken("variable", $["ENTITY_INSTANCE_NAME"]!, ["declaration"])),
          semanticToken("operator", "="),
          field("record", $["_Record"]!),
          ";",
        ),
        symbol: (self: Record<string, string>) => ({
          kind: "Entity",
          name: self["id"] ?? "",
          exports: [self["id"] ?? ""],
          attributes: {
            entityType: self["record"] ?? "",
          },
        }),
      }),

    _Record: ($) => choice($["SimpleRecord"]!, $["ComplexRecord"]!),

    SimpleRecord: ($) =>
      seq(
        field("keyword", semanticToken("class", $["KEYWORD"]!)),
        "(",
        optional(field("parameters", $["ParameterList"]!)),
        ")",
      ),

    ComplexRecord: ($) => seq("(", repeat1($["SimpleRecord"]!), ")"),

    ParameterList: ($) => seq($["_Parameter"]!, repeat(seq(",", $["_Parameter"]!))),

    _Parameter: ($) =>
      choice(
        $["TypedParameter"]!,
        $["EntityReference"]!,
        $["REAL"]!,
        $["INTEGER"]!,
        $["STRING"]!,
        $["BINARY"]!,
        $["ENUMERATION"]!,
        $["ListValue"]!,
        $["OMITTED_PARAMETER"]!,
        $["DERIVED_PARAMETER"]!,
      ),

    EntityReference: ($) =>
      ref({
        syntax: field("target", semanticToken("variable", $["ENTITY_INSTANCE_NAME"]!)),
        name: (self: Record<string, string>) => self["target"] ?? "",
        targetKinds: ["Entity"],
        resolve: "lexical",
      }),

    TypedParameter: ($) =>
      seq(
        field("keyword", semanticToken("type", $["KEYWORD"]!)),
        "(",
        optional(field("parameters", $["ParameterList"]!)),
        ")",
      ),

    ListValue: ($) => seq("(", optional($["ParameterList"]!), ")"),

    OMITTED_PARAMETER: () => semanticToken("keyword", "$"),

    DERIVED_PARAMETER: () => semanticToken("operator", "*"),

    // Terminals
    ENTITY_INSTANCE_NAME: () => semanticToken("variable", /#[0-9]+/),

    VALUE_INSTANCE_NAME: () => semanticToken("variable", /@[0-9]+/),

    URI_REFERENCE: () => semanticToken("namespace", /<[^>\r\n]*>/),

    KEYWORD: () => semanticToken("type", /[A-Z][A-Z0-9_]*/),

    INTEGER: () => semanticToken("number", /[+-]?[0-9]+/),

    REAL: () => semanticToken("number", /[+-]?[0-9]+\.[0-9]*([eE][+-]?[0-9]+)?/),

    STRING: () => semanticToken("string", /'([^']|'')*'/),

    BINARY: () => semanticToken("number", /"[0-9A-Fa-f]*"/),

    SIGNATURE_BASE64: () => semanticToken("string", /[A-Za-z0-9+][A-Za-z0-9+/=]*[a-z=][A-Za-z0-9+/=]*/),

    ENUMERATION: () => semanticToken("enumMember", /\.[A-Z][A-Z0-9_]*\./),

    BLOCK_COMMENT: () => semanticToken("comment", /\/\*[^*]*\*+([^/*][^*]*\*+)*\//),
  },
});

export default stepLanguage;
