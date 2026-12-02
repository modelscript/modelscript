// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — NVIDIA SimReady OpenUSD Compiler & Compliance Validator.
 *
 * Extends {@link compileToUsd} with UsdPhysics schemas (`PhysicsScene`,
 * `PhysicsRigidBodyAPI`, `PhysicsCollisionAPI`, `PhysicsMassAPI`, optional
 * `PhysicsArticulationRootAPI`) and inertia properties derived from watertight
 * manifold geometry, and validates `.usda` stages against SimReady readiness gates.
 */

import { ManifoldWorker } from "./manifold-worker.js";
import { analyzeMeshQuality } from "./orthographic-render.js";
import type { Solid } from "./types.js";
import { compileToUsd, sanitizeUsdIdentifier, type UsdExportOptions } from "./usd-compiler.js";

export interface SimReadyCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface SimReadyValidationResult {
  readonly valid: boolean;
  readonly score: number;
  readonly checks: SimReadyCheckResult[];
  readonly primCount: number;
}

export interface SimReadyUsdOptions extends UsdExportOptions {
  /** Material density in kg/m^3 (default: 1000.0). */
  density?: number | undefined;
  /** Explicit rigid-body mass in kg. Computed from volume * density when omitted. */
  mass?: number | undefined;
  /** Gravity unit direction vector. Defaults to [0, 0, -1] for Z-up or [0, -1, 0] for Y-up. */
  gravityDirection?: readonly [number, number, number] | undefined;
  /** Gravitational acceleration magnitude in m/s^2 (default: 9.81). */
  gravityMagnitude?: number | undefined;
  /** Collision approximation token (default: "convexHull"). */
  collisionApproximation?: "convexHull" | "convexDecomposition" | "meshSimplification" | "none" | undefined;
  /** Whether to attach PhysicsArticulationRootAPI on the root prim (default: false). */
  includeArticulationRoot?: boolean | undefined;
  /** Whether rigid-body dynamics are enabled (default: true). */
  rigidBodyEnabled?: boolean | undefined;
  /** Whether collision is enabled (default: true). */
  collisionEnabled?: boolean | undefined;
}

function fmtFloat(n: number): string {
  if (!Number.isFinite(n) || Object.is(n, -0)) return "0.0";
  if (Number.isInteger(n)) return `${n}.0`;
  const s = n.toFixed(6).replace(/\.?0+$/, "");
  return s.includes(".") ? s : `${s}.0`;
}

/**
 * Validates an ASCII OpenUSD (`.usda`) stage against NVIDIA SimReady physics,
 * stage-metadata, articulation, and mesh-topology requirements.
 */
export function validateSimReadyUsd(usdaText: string): SimReadyValidationResult {
  const text = usdaText ?? "";
  const checks: SimReadyCheckResult[] = [];

  // Count all `def <Type> "<Name>"` prim declarations
  const primMatches = text.match(/^\s*def\s+[A-Za-z_][A-Za-z0-9_]*\s+"[^"]+"/gm) ?? [];
  const primCount = primMatches.length;

  // 1. #usda 1.0 header
  const hasUsdaHeader = /^\s*#usda\s+1\.0\b/m.test(text);
  checks.push({
    name: "usda_header",
    passed: hasUsdaHeader,
    detail: hasUsdaHeader ? "Found #usda 1.0 header." : "Missing #usda 1.0 stage header.",
  });

  // 2. upAxis
  const upAxisMatch = /\bupAxis\s*=\s*"(Y|Z)"/.exec(text);
  checks.push({
    name: "up_axis",
    passed: upAxisMatch !== null,
    detail: upAxisMatch ? `Stage upAxis = "${upAxisMatch[1]}".` : 'Missing stage metadata upAxis ("Y" or "Z").',
  });

  // 3. metersPerUnit
  const mpuMatch = /\bmetersPerUnit\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text);
  const mpuVal = mpuMatch ? Number(mpuMatch[1]) : NaN;
  const mpuOk = Number.isFinite(mpuVal) && mpuVal > 0;
  checks.push({
    name: "meters_per_unit",
    passed: mpuOk,
    detail: mpuOk ? `Stage metersPerUnit = ${mpuVal}.` : "Missing or non-positive metersPerUnit stage metadata.",
  });

  // 4. defaultPrim
  const defaultPrimMatch = /\bdefaultPrim\s*=\s*"([^"]+)"/.exec(text);
  const defaultPrimName = defaultPrimMatch?.[1] ?? "";
  const escapedDefaultPrim = defaultPrimName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hasMatchingDefaultPrim =
    defaultPrimName.length > 0 &&
    new RegExp(`^\\s*def\\s+[A-Za-z_][A-Za-z0-9_]*\\s+"${escapedDefaultPrim}"`, "m").test(text);
  checks.push({
    name: "default_prim",
    passed: hasMatchingDefaultPrim,
    detail: hasMatchingDefaultPrim
      ? `defaultPrim "${defaultPrimName}" resolves to a declared prim.`
      : defaultPrimName
        ? `defaultPrim "${defaultPrimName}" has no matching def prim.`
        : "Missing defaultPrim stage metadata.",
  });

  // 5. PhysicsScene
  const hasPhysicsScene = /\bdef\s+PhysicsScene\b/.test(text);
  checks.push({
    name: "physics_scene",
    passed: hasPhysicsScene,
    detail: hasPhysicsScene ? "PhysicsScene prim declared." : "Missing PhysicsScene prim.",
  });

  // 6. PhysicsRigidBodyAPI
  const hasRigidBodyApi = /\bPhysicsRigidBodyAPI\b/.test(text);
  checks.push({
    name: "rigid_body_api",
    passed: hasRigidBodyApi,
    detail: hasRigidBodyApi ? "PhysicsRigidBodyAPI schema applied." : "Missing PhysicsRigidBodyAPI schema.",
  });

  // 7. PhysicsCollisionAPI
  const hasCollisionApi = /\bPhysicsCollisionAPI\b/.test(text);
  checks.push({
    name: "collision_api",
    passed: hasCollisionApi,
    detail: hasCollisionApi ? "PhysicsCollisionAPI schema applied." : "Missing PhysicsCollisionAPI schema.",
  });

  // 8. PhysicsMassAPI
  const hasMassApi = /\bPhysicsMassAPI\b/.test(text);
  checks.push({
    name: "mass_api",
    passed: hasMassApi,
    detail: hasMassApi ? "PhysicsMassAPI schema applied." : "Missing PhysicsMassAPI schema.",
  });

  // 9. physics:mass finite & non-negative
  const massMatches = [...text.matchAll(/\bphysics:mass\s*=\s*([^\s\n\r]+)/g)];
  let massValid = false;
  let massDetail = "Missing physics:mass attribute.";
  if (massMatches.length > 0) {
    const parsedValues = massMatches.map((m) => Number(m[1]));
    const allValid = parsedValues.every((v) => Number.isFinite(v) && v >= 0);
    massValid = allValid;
    massDetail = allValid
      ? `Verified ${parsedValues.length} finite non-negative physics:mass declaration(s).`
      : `Invalid physics:mass value(s) detected: ${massMatches.map((m) => m[1]).join(", ")}.`;
  } else if (hasMassApi && /\bphysics:density\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.test(text)) {
    const densMatch = /\bphysics:density\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text);
    const densVal = densMatch ? Number(densMatch[1]) : NaN;
    if (Number.isFinite(densVal) && densVal >= 0) {
      massValid = true;
      massDetail = `PhysicsMassAPI specifies finite non-negative physics:density = ${densVal}.`;
    }
  }
  checks.push({
    name: "physics_mass",
    passed: massValid,
    detail: massDetail,
  });

  // 10. Articulation roots (required whenever physics joints exist; compliant when explicitly applied or joint-free)
  const hasJoints = /\bdef\s+Physics(?:Revolute|Prismatic|Fixed|Spherical|D6|Distance)?Joint\b/.test(text);
  const hasArticulationRoot = /\bPhysicsArticulationRootAPI\b/.test(text);
  const articulationOk = !hasJoints || hasArticulationRoot;
  checks.push({
    name: "articulation_root",
    passed: articulationOk,
    detail: hasArticulationRoot
      ? "PhysicsArticulationRootAPI declared."
      : hasJoints
        ? "Articulation joints detected without PhysicsArticulationRootAPI."
        : "No articulation joints present; single rigid-body asset compliant.",
  });

  // 11. Mesh topology refs (UsdGeomMesh topology attributes, USD geometric primitives, or external references/payloads)
  const hasMeshPrim = /\bdef\s+Mesh\b/.test(text);
  const hasMeshTopology =
    /\bfaceVertexCounts\s*=\s*\[[^\]]+\]/.test(text) &&
    /\bfaceVertexIndices\s*=\s*\[[^\]]+\]/.test(text) &&
    /\bpoints\s*=\s*\[[^\]]+\]/.test(text);
  const hasGeomPrimitive = /\bdef\s+(?:Cube|Sphere|Cylinder|Capsule|Cone)\b/.test(text);
  const hasExternalRef = /\b(?:references|payload)\s*=\s*@[^@]+@/.test(text);
  const meshRefOk = (hasMeshPrim && hasMeshTopology) || hasGeomPrimitive || hasExternalRef;
  checks.push({
    name: "mesh_topology",
    passed: meshRefOk,
    detail: meshRefOk
      ? hasMeshPrim && hasMeshTopology
        ? "UsdGeomMesh contains non-empty points, faceVertexCounts, and faceVertexIndices."
        : hasExternalRef
          ? "Stage contains external USD geometry reference/payload."
          : "Stage contains analytical UsdGeom primitive geometry."
      : "Missing valid UsdGeomMesh topology attributes or geometry references.",
  });

  const passedCount = checks.filter((c) => c.passed).length;
  const score = Math.round((passedCount / checks.length) * 100);

  return {
    valid: checks.every((c) => c.passed),
    score,
    checks,
    primCount,
  };
}

/**
 * Compiles a {@link Solid} CSG tree into an NVIDIA SimReady OpenUSD (`.usda`) stage
 * by extending {@link compileToUsd} with `PhysicsScene`, `PhysicsRigidBodyAPI`,
 * `PhysicsCollisionAPI`, `PhysicsMassAPI`, and computed physical inertia properties.
 */
export function compileSolidToSimReadyUsd(solid: Solid, options?: SimReadyUsdOptions): string {
  const stageName = sanitizeUsdIdentifier(options?.stageName ?? "Model");
  const upAxis = options?.upAxis ?? "Z";
  const metersPerUnit = options?.metersPerUnit ?? 1.0;
  const density =
    options?.density !== undefined && Number.isFinite(options.density) && options.density > 0
      ? options.density
      : 1000.0;
  const gravityDirection =
    options?.gravityDirection ?? (upAxis === "Y" ? ([0, -1, 0] as const) : ([0, 0, -1] as const));
  const gravityMagnitude =
    options?.gravityMagnitude !== undefined && Number.isFinite(options.gravityMagnitude)
      ? options.gravityMagnitude
      : 9.81;
  const approximation = options?.collisionApproximation ?? "convexHull";
  const rigidBodyEnabled = options?.rigidBodyEnabled !== false;
  const collisionEnabled = options?.collisionEnabled !== false;

  const baseUsda = compileToUsd(solid, {
    ...options,
    stageName,
    upAxis,
    metersPerUnit,
  });

  // Compute physical mass & diagonal inertia tensor from watertight mesh metrics
  const mesh = ManifoldWorker.evaluateSolid(solid);
  const metrics = analyzeMeshQuality(mesh);

  const unitScale = metersPerUnit > 0 && Number.isFinite(metersPerUnit) ? metersPerUnit : 1.0;
  const volumeM3 = metrics.volume * unitScale * unitScale * unitScale;
  const computedMass = volumeM3 > 0 ? volumeM3 * density : 1e-4;
  const mass =
    options?.mass !== undefined && Number.isFinite(options.mass) && options.mass >= 0
      ? options.mass
      : Math.max(1e-4, computedMass);

  const sx = Math.max(1e-4, metrics.aabb.size[0] * unitScale);
  const sy = Math.max(1e-4, metrics.aabb.size[1] * unitScale);
  const sz = Math.max(1e-4, metrics.aabb.size[2] * unitScale);

  const ix = (mass * (sy * sy + sz * sz)) / 12;
  const iy = (mass * (sx * sx + sz * sz)) / 12;
  const iz = (mass * (sx * sx + sy * sy)) / 12;

  const comX = (metrics.aabb.min[0] + metrics.aabb.max[0]) * 0.5;
  const comY = (metrics.aabb.min[1] + metrics.aabb.max[1]) * 0.5;
  const comZ = (metrics.aabb.min[2] + metrics.aabb.max[2]) * 0.5;

  const rootApis = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"];
  if (options?.includeArticulationRoot) {
    rootApis.push("PhysicsArticulationRootAPI");
  }
  const rootApiList = rootApis.map((api) => `"${api}"`).join(", ");

  const rootHeaderPattern = new RegExp(`def Xform "${stageName}" \\(\\n    kind = "component"\\n\\)\\n\\{`);

  const physicsBlock = [
    `def Xform "${stageName}" (`,
    `    kind = "component"`,
    `    prepend apiSchemas = [${rootApiList}]`,
    `)`,
    `{`,
    `    bool physics:rigidBodyEnabled = ${rigidBodyEnabled ? "true" : "false"}`,
    `    float physics:mass = ${fmtFloat(mass)}`,
    `    float physics:density = ${fmtFloat(density)}`,
    `    float3 physics:diagonalInertia = (${fmtFloat(ix)}, ${fmtFloat(iy)}, ${fmtFloat(iz)})`,
    `    point3f physics:centerOfMass = (${fmtFloat(comX)}, ${fmtFloat(comY)}, ${fmtFloat(comZ)})`,
    ``,
    `    def PhysicsScene "physicsScene"`,
    `    {`,
    `        vector3f physics:gravityDirection = (${fmtFloat(gravityDirection[0])}, ${fmtFloat(gravityDirection[1])}, ${fmtFloat(gravityDirection[2])})`,
    `        float physics:gravityMagnitude = ${fmtFloat(gravityMagnitude)}`,
    `    }`,
  ].join("\n");

  let simReady = baseUsda.replace(rootHeaderPattern, physicsBlock);
  simReady = simReady.replace(
    `    def Mesh "geometry"\n    {`,
    [
      `    def Mesh "geometry" (`,
      `        prepend apiSchemas = ["PhysicsCollisionAPI"]`,
      `    )`,
      `    {`,
      `        bool physics:collisionEnabled = ${collisionEnabled ? "true" : "false"}`,
      `        uniform token physics:approximation = "${approximation}"`,
    ].join("\n"),
  );

  return simReady;
}
