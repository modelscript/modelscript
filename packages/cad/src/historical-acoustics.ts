// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Historical & Architectural Room Acoustics Coupling.
 *
 * Couples procedural CAD room solids (`box` rectangular naves and `cylinder`
 * vaulted rotundas) with Sabine/Eyring reverberation metrics, Schroeder crossover
 * frequency, axial modal frequencies, and `@modelscript/runtime` `DAEBuilder`
 * differential equation lowering (Sabine energy decay + optional Helmholtz
 * acoustic cavity resonator).
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  FLAG_VAR_STATE,
  VarType,
  Variability,
} from "@modelscript/runtime";
import { box, cylinder } from "./primitives.js";
import type { Solid, Vec3 } from "./types.js";
import { SolidKind } from "./types.js";

/** Supported historical room geometry archetypes. */
export type HistoricalRoomShape = "rectangular" | "nave" | "rotunda";

/** Surface patch area and Sabine acoustic absorption coefficient. */
export interface AcousticSurfaceSpec {
  /** Descriptive surface identifier (e.g., "limestone_walls", "coffered_dome"). */
  readonly name: string;
  /** Surface area in square meters [m^2]. */
  readonly areaM2: number;
  /** Sabine absorption coefficient in [0, 1]. */
  readonly absorptionCoeff: number;
}

/** Optional Helmholtz cavity resonator (e.g., Vitruvian bronze/clay echeia) coupled to the room. */
export interface HelmholtzResonatorSpec {
  /** Neck aperture cross-sectional area in square meters [m^2]. */
  readonly neckAreaM2: number;
  /** Effective acoustic neck length (including end corrections) in meters [m]. */
  readonly neckLengthM: number;
  /** Resonator cavity volume in cubic meters [m^3]. */
  readonly cavityVolumeM3: number;
  /** Dimensionless viscous/radiation damping ratio (default `0.02`). */
  readonly dampingRatio?: number | undefined;
}

/** Specification of a historical architectural space for CAD and acoustic DAE modeling. */
export interface HistoricalRoomSpec {
  /** Optional room name (e.g., "Pantheon_Rotunda", "Romanesque_Nave"). */
  readonly name?: string | undefined;
  /** Architectural room geometry archetype (`"rectangular"`, `"nave"`, or `"rotunda"`). */
  readonly shape?: HistoricalRoomShape | undefined;
  /** Width along X in meters [m] (default `12` for rectangular/nave, or diameter if `radiusM` omitted). */
  readonly widthM?: number | undefined;
  /** Height along Y in meters [m] (default `10`). */
  readonly heightM?: number | undefined;
  /** Depth along Z in meters [m] (default `24`). */
  readonly depthM?: number | undefined;
  /** Radius in meters [m] for `"rotunda"` cylindrical rooms (default `widthM / 2` or `10`). */
  readonly radiusM?: number | undefined;
  /** Facet count for cylindrical `"rotunda"` solids (default `32`). */
  readonly segments?: number | undefined;
  /** Optional pre-built CAD `Solid` overriding procedural box/cylinder generation. */
  readonly solid?: Solid | undefined;
  /** Optional per-surface absorption breakdown (`A = sum(S_i * alpha_i)`). */
  readonly surfaces?: readonly AcousticSurfaceSpec[] | undefined;
  /** Uniform fallback Sabine absorption coefficient in (0, 1] (default `0.05`). */
  readonly defaultAbsorption?: number | undefined;
  /** Speed of sound in air in [m/s] (default `343.0`). */
  readonly speedOfSoundMPerS?: number | undefined;
  /** Acoustic source power in Watts [W] for the Sabine energy ODE (default `1.0`). */
  readonly sourcePowerW?: number | undefined;
  /** Initial room acoustic energy in Joules [J] (default `0.0`). */
  readonly initialEnergyJ?: number | undefined;
  /** Optional coupled Helmholtz cavity resonator specification. */
  readonly helmholtz?: HelmholtzResonatorSpec | undefined;
}

/** Extracted volume, surface area, and bounding dimensions of a CAD `Solid`. */
export interface SolidAcousticGeometry {
  /** Enclosed volume in cubic meters [m^3]. */
  readonly volumeM3: number;
  /** Total boundary surface area in square meters [m^2]. */
  readonly surfaceAreaM2: number;
  /** Characteristic bounding dimensions `[Lx, Ly, Lz]` in meters [m]. */
  readonly dimensionsM: Vec3;
}

/** Axial room modes along X, Y, and Z for harmonic orders n = 1, 2, 3. */
export interface RoomAxialModesByAxis {
  readonly x: readonly number[];
  readonly y: readonly number[];
  readonly z: readonly number[];
}

/** Computed architectural room acoustic metrics. */
export interface RoomAcousticMetrics {
  /** Room volume `V` in cubic meters [m^3]. */
  readonly volumeM3: number;
  /** Total interior surface area `S` in square meters [m^2]. */
  readonly surfaceAreaM2: number;
  /** Equivalent absorption area `A = sum(S_i * alpha_i)` in sabins [m^2]. */
  readonly equivalentAbsorptionM2: number;
  /** Area-weighted mean absorption coefficient `alpha_bar = A / S`. */
  readonly meanAbsorptionCoeff: number;
  /** Sabine reverberation time `RT60 = 0.161 * V / A` in seconds [s]. */
  readonly sabineRt60S: number;
  /** Eyring reverberation time `RT60 = 0.161 * V / (-S * ln(1 - alpha_bar))` in seconds [s]. */
  readonly eyringRt60S: number;
  /** Schroeder crossover frequency `f_s = 2000 * sqrt(RT60 / V)` in Hertz [Hz]. */
  readonly schroederFrequencyHz: number;
  /** Lowest axial modes `f_{n,0,0} = (c * n) / (2 * L)` for `n = 1, 2, 3` along the longest dimension `L`. */
  readonly axialModesHz: readonly number[];
  /** Axial modes along each Cartesian axis `[x, y, z]` for `n = 1, 2, 3`. */
  readonly axialModesByAxis: RoomAxialModesByAxis;
  /** Bounding dimensions `[Lx, Ly, Lz]` in meters [m]. */
  readonly principalDimensionsM: Vec3;
  /** Speed of sound used for calculations in [m/s]. */
  readonly speedOfSoundMPerS: number;
}

function assertPositive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number; received ${value}.`);
  }
  return value;
}

function computePolygon2dArea(polygon: readonly [number, number][]): number {
  if (polygon.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p1 = polygon[i] ?? [0, 0];
    const p2 = polygon[(i + 1) % polygon.length] ?? [0, 0];
    sum += p1[0] * p2[1] - p2[0] * p1[1];
  }
  return Math.abs(sum) * 0.5;
}

function computePolygon2dPerimeter(polygon: readonly [number, number][]): number {
  if (polygon.length < 2) return 0;
  let perim = 0;
  for (let i = 0; i < polygon.length; i++) {
    const p1 = polygon[i] ?? [0, 0];
    const p2 = polygon[(i + 1) % polygon.length] ?? [0, 0];
    perim += Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  }
  return perim;
}

/**
 * Computes analytical volume, surface area, and bounding dimensions from a CAD {@link Solid}.
 */
export function computeSolidAcousticGeometry(solid: Solid): SolidAcousticGeometry {
  switch (solid.kind) {
    case SolidKind.Box: {
      const w = assertPositive(solid.width, "BoxSolid.width");
      const h = assertPositive(solid.height, "BoxSolid.height");
      const d = assertPositive(solid.depth, "BoxSolid.depth");
      return {
        volumeM3: w * h * d,
        surfaceAreaM2: 2 * (w * h + w * d + h * d),
        dimensionsM: [w, h, d],
      };
    }
    case SolidKind.Cylinder: {
      const rb = assertPositive(solid.radiusBottom ?? solid.radius, "CylinderSolid.radiusBottom");
      const rt = assertPositive(solid.radiusTop ?? solid.radius, "CylinderSolid.radiusTop");
      const h = assertPositive(solid.height, "CylinderSolid.height");
      const slant = Math.hypot(rb - rt, h);
      const volumeM3 = (Math.PI * h * (rb * rb + rb * rt + rt * rt)) / 3;
      const surfaceAreaM2 = Math.PI * (rb * rb + rt * rt) + Math.PI * (rb + rt) * slant;
      const maxD = 2 * Math.max(rb, rt);
      return {
        volumeM3,
        surfaceAreaM2,
        dimensionsM: [maxD, h, maxD],
      };
    }
    case SolidKind.Sphere: {
      const r = assertPositive(solid.radius, "SphereSolid.radius");
      return {
        volumeM3: (4 / 3) * Math.PI * r * r * r,
        surfaceAreaM2: 4 * Math.PI * r * r,
        dimensionsM: [2 * r, 2 * r, 2 * r],
      };
    }
    case SolidKind.Torus: {
      const major = assertPositive(solid.major, "TorusSolid.major");
      const minor = assertPositive(solid.minor, "TorusSolid.minor");
      return {
        volumeM3: 2 * Math.PI * Math.PI * major * minor * minor,
        surfaceAreaM2: 4 * Math.PI * Math.PI * major * minor,
        dimensionsM: [2 * (major + minor), 2 * (major + minor), 2 * minor],
      };
    }
    case SolidKind.Extrusion: {
      const h = assertPositive(solid.height, "ExtrusionSolid.height");
      const area = computePolygon2dArea(solid.polygon);
      const perim = computePolygon2dPerimeter(solid.polygon);
      let minX = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const [x, y] of solid.polygon) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const dx = Number.isFinite(minX) ? Math.max(1e-6, maxX - minX) : 1;
      const dy = Number.isFinite(minY) ? Math.max(1e-6, maxY - minY) : 1;
      return {
        volumeM3: area * h,
        surfaceAreaM2: 2 * area + perim * h,
        dimensionsM: [dx, dy, h],
      };
    }
    case SolidKind.Transform: {
      const inner = computeSolidAcousticGeometry(solid.child);
      const m = solid.matrix;
      const sx = Math.hypot(m[0], m[1], m[2]) || 1;
      const sy = Math.hypot(m[4], m[5], m[6]) || 1;
      const sz = Math.hypot(m[8], m[9], m[10]) || 1;
      const volScale = sx * sy * sz;
      const areaScale = Math.pow(volScale, 2 / 3);
      return {
        volumeM3: inner.volumeM3 * volScale,
        surfaceAreaM2: inner.surfaceAreaM2 * areaScale,
        dimensionsM: [inner.dimensionsM[0] * sx, inner.dimensionsM[1] * sy, inner.dimensionsM[2] * sz],
      };
    }
    case SolidKind.Union:
    case SolidKind.Subtract:
    case SolidKind.Intersect: {
      const left = computeSolidAcousticGeometry(solid.left);
      const right = computeSolidAcousticGeometry(solid.right);
      const volumeM3 =
        solid.kind === SolidKind.Union
          ? left.volumeM3 + right.volumeM3
          : solid.kind === SolidKind.Subtract
            ? Math.max(1e-6, left.volumeM3 - right.volumeM3)
            : Math.min(left.volumeM3, right.volumeM3);
      const surfaceAreaM2 =
        solid.kind === SolidKind.Union
          ? left.surfaceAreaM2 + right.surfaceAreaM2
          : solid.kind === SolidKind.Subtract
            ? left.surfaceAreaM2 + right.surfaceAreaM2
            : Math.min(left.surfaceAreaM2, right.surfaceAreaM2);
      const dimensionsM: Vec3 = [
        Math.max(left.dimensionsM[0], right.dimensionsM[0]),
        Math.max(left.dimensionsM[1], right.dimensionsM[1]),
        Math.max(left.dimensionsM[2], right.dimensionsM[2]),
      ];
      return { volumeM3, surfaceAreaM2, dimensionsM };
    }
    case SolidKind.TaggedPatch:
    case SolidKind.Fillet:
    case SolidKind.Chamfer:
    case SolidKind.Shell:
    case SolidKind.OffsetFace:
    case SolidKind.DeleteFaces:
    case SolidKind.LinearPattern:
    case SolidKind.CircularPattern:
      return computeSolidAcousticGeometry(solid.child);
    default: {
      throw new RangeError(
        `Unsupported Solid kind for analytical acoustic geometry: ${(solid as { kind: string }).kind}.`,
      );
    }
  }
}

/**
 * Constructs a procedural CAD `BoxSolid` (rectangular nave) or `CylinderSolid`
 * (vaulted rotunda) from a {@link HistoricalRoomSpec}.
 */
export function buildHistoricalRoomGeometry(spec: HistoricalRoomSpec): Solid {
  if (spec.solid) {
    return spec.solid;
  }

  const shape: HistoricalRoomShape = spec.shape ?? "rectangular";
  const roomName = spec.name ?? (shape === "rotunda" ? "HistoricalRotunda" : "HistoricalNave");

  if (shape === "rotunda") {
    const radius = assertPositive(
      spec.radiusM ?? (spec.widthM !== undefined ? spec.widthM * 0.5 : 10),
      "HistoricalRoomSpec.radiusM",
    );
    const height = assertPositive(spec.heightM ?? 14, "HistoricalRoomSpec.heightM");
    const segments = spec.segments ?? 32;
    return cylinder({
      radius,
      height,
      segments,
      name: roomName,
    });
  }

  const width = assertPositive(spec.widthM ?? 12, "HistoricalRoomSpec.widthM");
  const height = assertPositive(spec.heightM ?? 10, "HistoricalRoomSpec.heightM");
  const depth = assertPositive(spec.depthM ?? 24, "HistoricalRoomSpec.depthM");
  return box({
    width,
    height,
    depth,
    name: roomName,
  });
}

function axialModesForLength(speedOfSound: number, lengthM: number): readonly number[] {
  const safeL = assertPositive(lengthM, "Room axial length");
  return [1, 2, 3].map((n) => (speedOfSound * n) / (2 * safeL));
}

/**
 * Computes Sabine & Eyring reverberation times (`RT60`), equivalent absorption `A`,
 * Schroeder crossover frequency `f_s`, and lowest axial room modes from a CAD
 * {@link Solid} or {@link HistoricalRoomSpec}.
 */
export function computeRoomAcousticMetrics(spec: HistoricalRoomSpec): RoomAcousticMetrics {
  const solid = buildHistoricalRoomGeometry(spec);
  const geom = computeSolidAcousticGeometry(solid);
  const c = assertPositive(spec.speedOfSoundMPerS ?? 343.0, "speedOfSoundMPerS");

  const V = assertPositive(geom.volumeM3, "Room volume");
  const S = assertPositive(geom.surfaceAreaM2, "Room surface area");

  let equivalentAbsorptionM2 = 0;
  if (spec.surfaces && spec.surfaces.length > 0) {
    for (const surf of spec.surfaces) {
      if (!Number.isFinite(surf.areaM2) || surf.areaM2 < 0) {
        throw new RangeError(`Surface '${surf.name}' areaM2 must be non-negative; received ${surf.areaM2}.`);
      }
      if (!Number.isFinite(surf.absorptionCoeff) || surf.absorptionCoeff < 0 || surf.absorptionCoeff > 1) {
        throw new RangeError(
          `Surface '${surf.name}' absorptionCoeff must be in [0, 1]; received ${surf.absorptionCoeff}.`,
        );
      }
      equivalentAbsorptionM2 += surf.areaM2 * surf.absorptionCoeff;
    }
    assertPositive(equivalentAbsorptionM2, "Total equivalent absorption area A");
  } else {
    const alpha = spec.defaultAbsorption ?? 0.05;
    if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) {
      throw new RangeError(`defaultAbsorption must be in (0, 1]; received ${alpha}.`);
    }
    equivalentAbsorptionM2 = S * alpha;
  }

  const meanAbsorptionCoeff = equivalentAbsorptionM2 / S;
  const eyringAlpha = Math.min(0.999999, Math.max(1e-9, meanAbsorptionCoeff));
  const sabineRt60S = (0.161 * V) / equivalentAbsorptionM2;
  const eyringRt60S = (0.161 * V) / (-S * Math.log(1 - eyringAlpha));
  const schroederFrequencyHz = 2000 * Math.sqrt(sabineRt60S / V);

  const [lx, ly, lz] = geom.dimensionsM;
  const principalLength = Math.max(lx, ly, lz);
  const axialModesHz = axialModesForLength(c, principalLength);

  return {
    volumeM3: V,
    surfaceAreaM2: S,
    equivalentAbsorptionM2,
    meanAbsorptionCoeff,
    sabineRt60S,
    eyringRt60S,
    schroederFrequencyHz,
    axialModesHz,
    axialModesByAxis: {
      x: axialModesForLength(c, lx),
      y: axialModesForLength(c, ly),
      z: axialModesForLength(c, lz),
    },
    principalDimensionsM: geom.dimensionsM,
    speedOfSoundMPerS: c,
  };
}

function addParameter(dae: DAEBuilder, name: string, value: number): number {
  return dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, value, 0);
}

function addState(dae: DAEBuilder, name: string, startValue: number): number {
  return dae.addVariable(name, VarType.Real, Variability.Continuous, Causality.Local, startValue, FLAG_VAR_STATE);
}

/**
 * Lowers a historical room's Sabine reverberation energy decay ODE:
 *   `der(E) = P_src - ((c * A) / (4 * V)) * E`
 * and optional coupled Helmholtz acoustic cavity resonator ODE into a
 * `@modelscript/runtime` `DAEBuilder` arena.
 */
export function buildHistoricalRoomAcousticsDae(spec: HistoricalRoomSpec): DAEBuilder {
  const metrics = computeRoomAcousticMetrics(spec);
  const modelName = spec.name ?? "HistoricalRoomAcoustics";
  const dae = new DAEBuilder(undefined, modelName, "Sabine reverberation & Helmholtz cavity acoustics ODE");

  const sourcePowerW = spec.sourcePowerW ?? 1.0;
  const initialEnergyJ = spec.initialEnergyJ ?? 0.0;

  addState(dae, "E", initialEnergyJ);
  addParameter(dae, "c", metrics.speedOfSoundMPerS);
  addParameter(dae, "V", metrics.volumeM3);
  addParameter(dae, "A", metrics.equivalentAbsorptionM2);
  addParameter(dae, "P_src", sourcePowerW);

  const eRef = (): number => dae.addNameExpr("E");
  const cRef = (): number => dae.addNameExpr("c");
  const vRef = (): number => dae.addNameExpr("V");
  const aRef = (): number => dae.addNameExpr("A");
  const pSrcRef = (): number => dae.addNameExpr("P_src");

  // der(E) = P_src - ((c * A) / (4 * V)) * E
  const decayCoeff = dae.addBinaryExpr(
    BinOp.Div,
    dae.addBinaryExpr(BinOp.Mul, cRef(), aRef()),
    dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(4.0), vRef()),
  );
  const decayFlux = dae.addBinaryExpr(BinOp.Mul, decayCoeff, eRef());
  dae.addEquation(EqKind.Simple, dae.addDerExpr(eRef()), dae.addBinaryExpr(BinOp.Sub, pSrcRef(), decayFlux));

  if (spec.helmholtz) {
    const neckArea = assertPositive(spec.helmholtz.neckAreaM2, "helmholtz.neckAreaM2");
    const neckLength = assertPositive(spec.helmholtz.neckLengthM, "helmholtz.neckLengthM");
    const cavityVolume = assertPositive(spec.helmholtz.cavityVolumeM3, "helmholtz.cavityVolumeM3");
    const dampingRatio = spec.helmholtz.dampingRatio ?? 0.02;
    if (!Number.isFinite(dampingRatio) || dampingRatio < 0) {
      throw new RangeError(`helmholtz.dampingRatio must be non-negative; received ${dampingRatio}.`);
    }

    const omegaH = metrics.speedOfSoundMPerS * Math.sqrt(neckArea / (cavityVolume * neckLength));

    addState(dae, "q_cav", 0.0);
    addState(dae, "v_cav", 0.0);

    addParameter(dae, "S_neck", neckArea);
    addParameter(dae, "L_eff", neckLength);
    addParameter(dae, "V_cav", cavityVolume);
    addParameter(dae, "zeta_h", dampingRatio);
    addParameter(dae, "omega_h", omegaH);

    const qRef = (): number => dae.addNameExpr("q_cav");
    const vCavRef = (): number => dae.addNameExpr("v_cav");
    const sNeckRef = (): number => dae.addNameExpr("S_neck");
    const lEffRef = (): number => dae.addNameExpr("L_eff");
    const zetaRef = (): number => dae.addNameExpr("zeta_h");
    const omegaRef = (): number => dae.addNameExpr("omega_h");

    // der(q_cav) = v_cav
    dae.addEquation(EqKind.Simple, dae.addDerExpr(qRef()), vCavRef());

    // der(v_cav) = -2 * zeta_h * omega_h * v_cav - (omega_h ^ 2) * q_cav + (S_neck / L_eff) * E
    const dampingTerm = dae.addExpression(
      ExprKind.Negate,
      0,
      dae.addBinaryExpr(
        BinOp.Mul,
        dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(2.0), dae.addBinaryExpr(BinOp.Mul, zetaRef(), omegaRef())),
        vCavRef(),
      ),
    );
    const restoringTerm = dae.addBinaryExpr(
      BinOp.Mul,
      dae.addBinaryExpr(BinOp.Pow, omegaRef(), dae.addRealLiteral(2.0)),
      qRef(),
    );
    const forcingTerm = dae.addBinaryExpr(BinOp.Mul, dae.addBinaryExpr(BinOp.Div, sNeckRef(), lEffRef()), eRef());
    const rhsVCav = dae.addBinaryExpr(BinOp.Add, dae.addBinaryExpr(BinOp.Sub, dampingTerm, restoringTerm), forcingTerm);
    dae.addEquation(EqKind.Simple, dae.addDerExpr(vCavRef()), rhsVCav);
  }

  return dae;
}
