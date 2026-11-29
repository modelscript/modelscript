// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — UsdPhysics Direct Linear-Memory DAE Arena Lowering.
 *
 * Ingests OpenUSD UsdPhysics stages (authored in NVIDIA Omniverse, Isaac Sim,
 * or Blender) and lowers rigid-body mechanisms directly into ModelScript's
 * WebAssembly Struct-of-Arrays DAEBuilder linear memory arena:
 *   1. Generalized joint coordinates: der(q) = qd
 *   2. Joint acceleration and effort balance: M * der(qd) + D * qd + G = tau
 *   3. Rigid body Cartesian tracking states (x, y, z)
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { UsdPrim, UsdStage } from "../types.js";

export interface UsdDaeOptions {
  /** Gravitational acceleration in m/s^2. Default: 9.80665 along -Z or -Y per stage upAxis. */
  gravity?: number | undefined;
  /** Viscous damping coefficient for movable joints. Default: 0.1 N*s/m or N*m*s/rad. */
  defaultDamping?: number | undefined;
}

export function lowerUsdToDae(stage: UsdStage, builder?: DAEBuilder, options?: UsdDaeOptions): DAEBuilder {
  const stageName = stage.metadata.defaultPrim ?? "UsdPhysicsStage";
  const dae = builder ?? new DAEBuilder(undefined, stageName);
  const dampingD = options?.defaultDamping ?? 0.1;
  const gravity = options?.gravity ?? 9.80665;
  const upAxis = stage.metadata.upAxis === "Y" ? "y" : "z";

  // 1. Identify Rigid Bodies
  const extractBodyProps = (
    prim: UsdPrim,
  ): { prim: UsdPrim; mass: number; diagonalInertia: [number, number, number] } => {
    const massAttr = prim.attributes.get("physics:mass");
    const mass = typeof massAttr?.value === "number" && massAttr.value > 0 ? massAttr.value : 1.0;

    const defaultInertia = Math.max(1e-4, mass * 0.1);
    const inertiaAttr = prim.attributes.get("physics:diagonalInertia");
    let diagonalInertia: [number, number, number] = [defaultInertia, defaultInertia, defaultInertia];
    if (inertiaAttr && Array.isArray(inertiaAttr.value)) {
      const ix = typeof inertiaAttr.value[0] === "number" ? Math.max(1e-4, inertiaAttr.value[0]) : defaultInertia;
      const iy = typeof inertiaAttr.value[1] === "number" ? Math.max(1e-4, inertiaAttr.value[1]) : defaultInertia;
      const iz = typeof inertiaAttr.value[2] === "number" ? Math.max(1e-4, inertiaAttr.value[2]) : defaultInertia;
      diagonalInertia = [ix, iy, iz];
    }

    return { prim, mass, diagonalInertia };
  };

  const rigidBodies = new Map<string, { prim: UsdPrim; mass: number; diagonalInertia: [number, number, number] }>();

  for (const [path, prim] of stage.prims.entries()) {
    const hasRigidBody = prim.apiSchemas.includes("PhysicsRigidBodyAPI");
    if (hasRigidBody || prim.typeName === "PhysicsRigidBody") {
      rigidBodies.set(path, extractBodyProps(prim));
    }
  }

  // 2. Identify Joints connecting bodies
  const joints: {
    prim: UsdPrim;
    type: "revolute" | "prismatic" | "fixed";
    body0: string;
    body1: string;
    axis: "X" | "Y" | "Z";
    lowerLimit?: number | undefined;
    upperLimit?: number | undefined;
  }[] = [];

  for (const prim of stage.prims.values()) {
    if (prim.typeName.startsWith("Physics") && prim.typeName.includes("Joint")) {
      const body0Rel = prim.relationships.get("physics:body0");
      const body1Rel = prim.relationships.get("physics:body1");

      const body0 = body0Rel?.targets[0] ?? "";
      const body1 = body1Rel?.targets[0] ?? "";

      let type: "revolute" | "prismatic" | "fixed" = "revolute";
      if (prim.typeName === "PhysicsPrismaticJoint") type = "prismatic";
      else if (prim.typeName === "PhysicsFixedJoint") type = "fixed";

      const axisAttr = prim.attributes.get("physics:axis");
      let axis: "X" | "Y" | "Z" = "Z";
      if (axisAttr && typeof axisAttr.value === "string") {
        const ax = axisAttr.value.replace(/['"]/g, "").toUpperCase();
        if (ax === "X" || ax === "Y" || ax === "Z") axis = ax;
      }

      const lowerAttr = prim.attributes.get("physics:lowerLimit");
      const upperAttr = prim.attributes.get("physics:upperLimit");

      joints.push({
        prim,
        type,
        body0,
        body1,
        axis,
        lowerLimit: typeof lowerAttr?.value === "number" ? lowerAttr.value : undefined,
        upperLimit: typeof upperAttr?.value === "number" ? upperAttr.value : undefined,
      });

      // Register referenced bodies if not explicitly tagged with API schema
      if (body0 && !rigidBodies.has(body0)) {
        const p = stage.prims.get(body0);
        if (p) rigidBodies.set(body0, extractBodyProps(p));
      }
      if (body1 && !rigidBodies.has(body1)) {
        const p = stage.prims.get(body1);
        if (p) rigidBodies.set(body1, extractBodyProps(p));
      }
    }
  }

  // 3. Emit Generalized Coordinates for Movable Joints
  for (const j of joints) {
    if (j.type === "fixed") continue;
    const jName = j.prim.name;

    // Joint coordinate q
    const qVarIdx = dae.addVariable(`${jName}.q`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    if (typeof j.lowerLimit === "number" && Number.isFinite(j.lowerLimit)) {
      dae.setVarAttr(qVarIdx, "min", dae.addRealLiteral(j.lowerLimit));
    }
    if (typeof j.upperLimit === "number" && Number.isFinite(j.upperLimit)) {
      dae.setVarAttr(qVarIdx, "max", dae.addRealLiteral(j.upperLimit));
    }
    // Joint velocity qd
    dae.addVariable(`${jName}.qd`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    // Joint actuator torque / effort tau
    dae.addVariable(`${jName}.tau`, VarType.Real, Variability.Continuous, Causality.Input, 0.0);

    // Kinematic differential equation: der(q) = qd
    dae.addEquation(EqKind.Simple, dae.addDerExpr(dae.addNameExpr(`${jName}.q`)), dae.addNameExpr(`${jName}.qd`));

    // Dynamic equation: M * der(qd) + D * qd = tau
    const childBody = rigidBodies.get(j.body1);
    const axisIdx = j.axis === "X" ? 0 : j.axis === "Y" ? 1 : 2;
    const effMass = childBody ? (j.type === "revolute" ? childBody.diagonalInertia[axisIdx] : childBody.mass) : 1.0;

    const accTerm = dae.addBinaryExpr(
      BinOp.Mul,
      dae.addRealLiteral(effMass),
      dae.addDerExpr(dae.addNameExpr(`${jName}.qd`)),
    );
    const dampTerm = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(dampingD), dae.addNameExpr(`${jName}.qd`));
    const lhs = dae.addBinaryExpr(BinOp.Add, accTerm, dampTerm);

    dae.addEquation(EqKind.Simple, lhs, dae.addNameExpr(`${jName}.tau`));
  }

  // 4. Emit 3D Cartesian translational kinematics & Newton-Euler dynamics for rigid bodies
  for (const b of rigidBodies.values()) {
    const bName = b.prim.name;
    const mass = b.mass;
    for (const axis of ["x", "y", "z"] as const) {
      const posVar = `${bName}.${axis}`;
      const velVar = `${bName}.v${axis}`;
      dae.addVariable(posVar, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable(velVar, VarType.Real, Variability.Continuous, Causality.Local, 0.0);

      // Kinematic relation: der(pos) = vel
      dae.addEquation(EqKind.Simple, dae.addDerExpr(dae.addNameExpr(posVar)), dae.addNameExpr(velVar));

      // Newton 2nd law: mass * der(vel) + dampingD * vel = F_gravity
      const accelTerm = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(mass), dae.addDerExpr(dae.addNameExpr(velVar)));
      const dampTerm = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(dampingD), dae.addNameExpr(velVar));
      const lhsDyn = dae.addBinaryExpr(BinOp.Add, accelTerm, dampTerm);
      const rhsForce = dae.addRealLiteral(axis === upAxis ? -(mass * gravity) : 0.0);
      dae.addEquation(EqKind.Simple, lhsDyn, rhsForce);
    }
  }

  return dae;
}
