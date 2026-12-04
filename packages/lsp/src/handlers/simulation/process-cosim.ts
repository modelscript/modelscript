// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  FeaCoSimParticipant as FeaCoSimParticipantType,
  LbmCoSimParticipant as LbmCoSimParticipantType,
  Orchestrator as OrchestratorType,
  WasmOpenFoamProvider as WasmOpenFoamProviderType,
} from "@modelscript/exchange/cosim";
import type { DAEBuilder } from "@modelscript/runtime";
import type { Tet4Mesher as Tet4MesherType } from "@modelscript/simulate";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { LspContext } from "../../lsp-context.js";
import type { CstNodeLike } from "../../utils/ast-utils.js";
import { extractNamedCallAttr } from "../../utils/lexical-utils.js";
import { ModelScriptParticipant } from "../modelscriptParticipant.js";
import type { ResolvedTargetClass } from "./target-resolution.js";
import type { SimulateRequestParams, SimulateResponse } from "./types.js";

async function resolveAndMeshCadForFea(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<ReturnType<typeof Tet4MesherType.createBoxMesh>> {
  const { StepMesher, Tet4Mesher } = await import("@modelscript/simulate");
  // Detect CAD annotation in source document if available
  let cadUri = params.cadUri;
  if (!cadUri && doc) {
    const docMgr = (
      context as unknown as {
        documentManager?: {
          documentTrees?: Map<string, { tree?: { rootNode?: CstNodeLike | null } | null }>;
        };
      }
    ).documentManager;
    const cachedTree = docMgr?.documentTrees?.get(doc.uri)?.tree;
    if (cachedTree?.rootNode) {
      const stack = [cachedTree.rootNode];
      while (stack.length > 0 && !cadUri) {
        const n = stack.pop();
        if (!n) continue;
        if (n.type === "annotation_clause" || n.type === "annotation" || n.type === "class_modification") {
          cadUri = extractNamedCallAttr(n.text, "cad", ["uri"], true);
        } else {
          for (const c of n.children || []) stack.push(c);
        }
      }
    }
    if (!cadUri) {
      cadUri = extractNamedCallAttr(doc.getText(), "cad", ["uri"], true);
    }
  }

  let mesh: ReturnType<typeof Tet4MesherType.createBoxMesh> | undefined;
  if (cadUri) {
    context.connection.console.info(`[simulate] Resolved CAD geometry reference: ${cadUri}`);
    try {
      // Resolve relative CAD URI against the active Modelica document URI
      let resolvedCadUri = cadUri;
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(cadUri) && !cadUri.startsWith("/")) {
        const baseUri = doc?.uri ?? params.uri;
        if (baseUri) {
          const lastSlash = baseUri.lastIndexOf("/");
          if (lastSlash >= 0) {
            resolvedCadUri = baseUri.slice(0, lastSlash + 1) + cadUri;
          }
        }
      }

      // 1. Try open workspace documents & virtual filesystem
      let cadData: string | Uint8Array | undefined =
        context.documents.get(resolvedCadUri)?.getText() ??
        context.documents.get(cadUri)?.getText() ??
        context.state.sharedContext?.fs?.read?.(resolvedCadUri) ??
        context.state.sharedContext?.fs?.read?.(cadUri);

      // 2. Fallback to Node filesystem when available
      if (!cadData && typeof process !== "undefined" && Boolean(process.versions?.node)) {
        try {
          const fsMod = await import("node:fs");
          const pathMod = await import("node:path");
          const fileUrlMod = await import("node:url");
          const candidatePaths: string[] = [];
          for (const u of [resolvedCadUri, cadUri]) {
            if (u.startsWith("file://")) {
              try {
                candidatePaths.push(fileUrlMod.fileURLToPath(u));
              } catch {
                candidatePaths.push(u.replace(/^file:\/\//i, ""));
              }
            } else if (pathMod.isAbsolute(u)) {
              candidatePaths.push(u);
            } else {
              const baseUri = doc?.uri ?? params.uri;
              if (baseUri?.startsWith("file://")) {
                try {
                  const baseDir = pathMod.dirname(fileUrlMod.fileURLToPath(baseUri));
                  candidatePaths.push(pathMod.resolve(baseDir, u));
                } catch {
                  // ignore
                }
              }
              candidatePaths.push(pathMod.resolve(u));
            }
          }
          for (const p of candidatePaths) {
            if (fsMod.existsSync(p)) {
              cadData = new Uint8Array(fsMod.readFileSync(p));
              break;
            }
          }
        } catch {
          // Node fs unavailable in browser worker
        }
      }

      if (cadData && cadData.length > 0) {
        const lowerCad = cadUri.toLowerCase();
        const mesherOpts = {
          resolution: 12,
          order: "quadratic" as const,
          patchRules: {
            tags: {
              minX: "fixed_hub",
              maxX: "motor_mount",
            },
          },
        };

        if (lowerCad.endsWith(".stl")) {
          const stlText = typeof cadData === "string" ? cadData : new TextDecoder().decode(cadData);
          const stlVerts: number[] = [];
          const stlInds: number[] = [];
          const vRegex =
            /vertex\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gi;
          let vm: RegExpExecArray | null;
          while ((vm = vRegex.exec(stlText)) !== null) {
            stlVerts.push(parseFloat(vm[1]!), parseFloat(vm[2]!), parseFloat(vm[3]!));
            stlInds.push(stlInds.length);
          }
          if (stlInds.length < 3 && typeof cadData !== "string" && cadData.byteLength >= 84) {
            // Binary STL fallback
            const dv = new DataView(cadData.buffer, cadData.byteOffset, cadData.byteLength);
            const triCount = dv.getUint32(80, true);
            if (84 + triCount * 50 <= cadData.byteLength) {
              for (let t = 0; t < triCount; t++) {
                const off = 84 + t * 50 + 12;
                for (let v = 0; v < 3; v++) {
                  const vo = off + v * 12;
                  stlVerts.push(dv.getFloat32(vo, true), dv.getFloat32(vo + 4, true), dv.getFloat32(vo + 8, true));
                  stlInds.push(stlInds.length);
                }
              }
            }
          }
          if (stlInds.length >= 3) {
            const res = StepMesher.meshStepToTetrahedra(
              { vertices: new Float32Array(stlVerts), indices: new Uint32Array(stlInds) },
              mesherOpts,
            );
            if (res.mesh.numElements > 0) {
              mesh = res.mesh;
            }
          }
        } else {
          const res = StepMesher.meshStepToTetrahedra(cadData, mesherOpts);
          if (res.mesh.numElements > 0) {
            mesh = res.mesh;
          }
        }

        if (mesh) {
          context.connection.console.info(
            `[simulate] Meshed CAD geometry (${cadUri}): ${mesh.numNodes} nodes, ${mesh.numElements} Tet10 elements.`,
          );
        }
      }
    } catch (cadErr) {
      context.connection.console.warn(
        `[simulate] CAD meshing failed for '${cadUri}', falling back to box mesh: ${
          cadErr instanceof Error ? cadErr.message : String(cadErr)
        }`,
      );
    }
  }

  if (!mesh) {
    mesh = Tet4Mesher.createBoxMesh({
      width: 0.12,
      height: 0.015,
      depth: 0.015,
      nx: 12,
      ny: 2,
      nz: 2,
      order: "quadratic",
      faceTags: {
        minX: "fixed_hub",
        maxX: "motor_mount",
      },
    });
  }
  return mesh;
}

/**
 * Launches a 3D FEA / LBM / OpenFOAM coupled co-simulation orchestrator in the background
 * for `process` classes or explicit `FEA`/`CFD` physics requests.
 */
export async function runProcessCosimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
  arena: DAEBuilder,
  target: ResolvedTargetClass,
  explicitPhysics: "FEA" | "CFD" | null,
  activeCosimSessions: Map<string, OrchestratorType>,
): Promise<SimulateResponse> {
  const lowerClassName = target.className.toLowerCase();
  const isFeaProcess =
    explicitPhysics === "FEA" ||
    (explicitPhysics === null &&
      target.classKind === "process" &&
      (lowerClassName.includes("fea") ||
        lowerClassName.includes("structural") ||
        lowerClassName.includes("stress") ||
        lowerClassName.includes("cantilever")));

  const isCfdProcess =
    explicitPhysics === "CFD" ||
    (explicitPhysics === null &&
      target.classKind === "process" &&
      (lowerClassName.includes("cfd") ||
        lowerClassName.includes("aero") ||
        lowerClassName.includes("flow") ||
        lowerClassName.includes("fluid")));

  context.connection.console.info(`[simulate] Launching Co-Simulation Orchestrator for ${target.className}...`);
  const exp = arena.experiment;
  const cosimStartTime = params.startTime ?? exp.startTime ?? 0;
  const cosimStopTime = params.stopTime ?? exp.stopTime ?? 0.2;
  const cosimStepSize = params.interval ?? exp.interval ?? 0.005;

  const { CoSimSession, FeaCoSimParticipant, LbmCoSimParticipant, Orchestrator, WasmOpenFoamProvider } =
    await import("@modelscript/exchange/cosim");

  const session = new CoSimSession("vscode-cosim", {
    startTime: cosimStartTime,
    stopTime: cosimStopTime,
    stepSize: cosimStepSize,
  });

  const modelica = new ModelScriptParticipant("1d-solver", target.className, arena);
  session.addParticipant(modelica);

  let feaParticipant: FeaCoSimParticipantType | null = null;
  let lbmParticipant: LbmCoSimParticipantType | null = null;
  let cfdParticipant: WasmOpenFoamProviderType | null = null;

  if (isFeaProcess) {
    context.connection.console.info(`[simulate] Initializing 3D FEA Structural Participant (Tet10 Quadratic)...`);
    const mesh = await resolveAndMeshCadForFea(context, params, doc);
    const aluminum = { E: 69e9, nu: 0.33, rho: 2700, yieldStrength: 270e6 };
    feaParticipant = new FeaCoSimParticipant("3d-fea", "StructuralArm", mesh, aluminum, {
      fixedTag: "fixed_hub",
      loadTag: "motor_mount",
      loadTags: ["motor_mount", "motor1_mount", "motor2_mount", "motor3_mount", "motor4_mount", "tip_load"],
      loadAxis: "y",
      corotational: true,
    } as ConstructorParameters<typeof FeaCoSimParticipantType>[4]);
    session.addParticipant(feaParticipant);

    // Find all force/thrust variables in Modelica arena (supporting multi-mount drones)
    const forceVarNames: string[] = [];
    let deflVarName = "";
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const name = arena.getVarName(i);
      const lower = name.toLowerCase();
      if (lower.includes("thrust") || lower.includes("force") || lower.endsWith(".f") || lower.includes("load")) {
        forceVarNames.push(name);
      }
      if (
        !deflVarName &&
        (lower.includes("deflection") || lower.includes("displacement") || lower === "w" || lower === "u_tip")
      ) {
        deflVarName = name;
      }
    }
    if (forceVarNames.length === 0) {
      context.connection.console.warn(
        `[simulate] No force/thrust variable found in '${target.className}' for 3D FEA coupling.`,
      );
      return {
        t: [],
        y: [],
        states: [],
        error: `Model '${target.className}' has no structural load variables (expected 'thrust', 'force', 'load', or connector '.f').`,
      };
    }

    // Map each detected force variable to 3D FEA (multi-mount patch routing)
    for (const fVar of forceVarNames) {
      session.coupling.addCoupling({
        from: { participantId: "1d-solver", variableName: fVar },
        to: { participantId: "3d-fea", variableName: fVar },
      });
    }

    // 2-way FSI: feedback 3D structural deflection to 1D Modelica
    if (deflVarName) {
      session.coupling.addCoupling({
        from: { participantId: "3d-fea", variableName: "maxDisplacement" },
        to: { participantId: "1d-solver", variableName: deflVarName },
      });
    }
  } else if (isCfdProcess) {
    context.connection.console.info(`[simulate] Initializing 3D LBM Aerodynamics CFD Participant...`);
    lbmParticipant = new LbmCoSimParticipant("3d-lbm", "AerodynamicsLBM", {
      config: {
        nx: 30,
        ny: 15,
        nz: 15,
        dx: 0.005,
        dt: 1e-4,
        tau: 0.6,
        density: 1.225,
        inletVelocity: [2.0, 0, 0],
        turbulenceModel: "smagorinsky_les",
      },
      obstacles: {
        cylinders: [{ center: [0.5, 0.5, 0.5], radius: 0.15, axis: "z", length: 0.6 }],
      },
    });
    session.addParticipant(lbmParticipant);

    // Coupling: Modelica velocity -> LBM inlet/wall, and LBM drag force -> Modelica
    let velVarName = "";
    let dragVarName = "";
    for (let i = 0; i < arena.varCount; i++) {
      if (arena.isVarRemoved(i)) continue;
      const name = arena.getVarName(i);
      const lower = name.toLowerCase();
      if (!velVarName && (lower.includes("speed") || lower.includes("velocity") || lower === "v" || lower === "vx")) {
        velVarName = name;
      }
      if (!dragVarName && (lower.includes("drag") || lower.includes("f_resist") || lower.includes("aero_force"))) {
        dragVarName = name;
      }
    }

    if (velVarName) {
      session.coupling.addCoupling({
        from: { participantId: "1d-solver", variableName: velVarName },
        to: { participantId: "3d-lbm", variableName: "velocity_x" },
      });
    }
    if (dragVarName) {
      session.coupling.addCoupling({
        from: { participantId: "3d-lbm", variableName: "aerodynamic_drag" },
        to: { participantId: "1d-solver", variableName: dragVarName },
      });
    }
  } else {
    cfdParticipant = new WasmOpenFoamProvider("3d-cfd", "InjectionCavity");
    cfdParticipant.metadata.variables = [
      { name: "gateInlet.p", causality: "input", type: "Real" },
      { name: "gateInlet.m_flow", causality: "output", type: "Real" },
    ];
    session.addParticipant(cfdParticipant);
    session.coupling.addCoupling({
      from: { participantId: "1d-solver", variableName: "fluidOut.p" },
      to: { participantId: "3d-cfd", variableName: "gateInlet.p" },
    });
    session.coupling.addCoupling({
      from: { participantId: "3d-cfd", variableName: "gateInlet.m_flow" },
      to: { participantId: "1d-solver", variableName: "fluidOut.m_flow" },
    });
  }

  const orchestrator = new Orchestrator(session, null, {
    onStep: (res) => {
      context.connection.console.info(`[Orchestrator] Step completed at t=${res.time}.`);
      context.connection.sendNotification("modelscript/cosimStream", {
        type: "step",
        time: res.time,
      });

      if (feaParticipant) {
        const feaPayload = feaParticipant.getMeshPayload();
        context.connection.sendNotification("modelscript/cosimStream", {
          type: "fea-frame",
          participantId: "3d-fea",
          time: res.time,
          payload: feaPayload,
        });
      }

      if (lbmParticipant) {
        const lbmPayload = lbmParticipant.getMeshPayload();
        context.connection.sendNotification("modelscript/cosimStream", {
          type: "cfd-frame",
          participantId: "3d-lbm",
          time: res.time,
          payload: lbmPayload,
        });
      }
    },
    onVtkData: (pid, time, data) => {
      context.connection.console.info(
        `[Orchestrator] VTK Data extracted from ${pid} at t=${time}. Length: ${data.length}`,
      );
      context.connection.sendNotification("modelscript/cosimStream", {
        type: "vtk",
        participantId: pid,
        time,
        data: Array.from(data),
      });
    },
    onComplete: () => {
      context.connection.console.info("[Orchestrator] Simulation completed.");
      context.connection.sendNotification("modelscript/cosimStream", { type: "complete" });
    },
    onError: (err) => {
      context.connection.console.error(`[Orchestrator] Simulation failed: ${err.message}`);
      context.connection.sendNotification("modelscript/cosimStream", { type: "error", message: err.message });
    },
    stepFiles: new Map([
      [
        "3d-cfd",
        new TextEncoder().encode(
          [
            "ISO-10303-21;",
            "HEADER;",
            "FILE_DESCRIPTION(('ModelScript Co-Simulation Geometric Boundary Model'), '2;1');",
            "FILE_NAME('cosim_boundary.step', '2026-09-28T00:00:00', ('ModelScript'), ('Engineering'), '', '', '');",
            "FILE_SCHEMA(('CONFIG_CONTROL_DESIGN'));",
            "ENDSEC;",
            "DATA;",
            "#1=CARTESIAN_POINT('ORIGIN', (0.0, 0.0, 0.0));",
            "#2=DIRECTION('Z_AXIS', (0.0, 0.0, 1.0));",
            "#3=DIRECTION('X_AXIS', (1.0, 0.0, 0.0));",
            "#4=AXIS2_PLACEMENT_3D('COORDINATE_SYSTEM', #1, #2, #3);",
            "#5=MANIFOLD_SOLID_BREP('FLUID_DOMAIN', #6);",
            "#6=CLOSED_SHELL('OUTER_BOUND', ());",
            "ENDSEC;",
            "END-ISO-10303-21;",
          ].join("\n"),
        ),
      ],
    ]),
  });

  const prevSession = activeCosimSessions.get(params.uri);
  if (prevSession) {
    context.connection.console.info(`[simulate] Aborting previous running co-simulation for ${params.uri}`);
    prevSession.abort();
    activeCosimSessions.delete(params.uri);
  }

  // Run asynchronously in the background so we can return empty result to close the request
  activeCosimSessions.set(params.uri, orchestrator);
  orchestrator
    .run()
    .catch((e) => console.error("Orchestrator failed:", e))
    .finally(() => {
      if (activeCosimSessions.get(params.uri) === orchestrator) {
        activeCosimSessions.delete(params.uri);
      }
    });

  return { t: [], y: [], states: [], parameters: [], experiment: exp };
}
