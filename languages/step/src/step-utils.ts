// SPDX-License-Identifier: AGPL-3.0-or-later

export type Vec3 = [number, number, number];

export interface StepTessellationOptions {
  /** Number of circumferential/parametric subdivisions for curved edges and surfaces (default: 16). */
  segments?: number | undefined;
  /** Optional chordal deflection tolerance for adaptive curve/surface sampling. */
  chordalDeflection?: number | undefined;
}

export interface StepFacePatch {
  faceId: string;
  faceName?: string | undefined;
  surfaceId: string;
  surfaceType: string;
  sameSense: boolean;
  vertices: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
  boundaryLoopPoints: Vec3[][];
  area?: number | undefined;
  color?: [number, number, number] | number[] | undefined;
}

export interface StepMeshMassProperties {
  volume: number;
  surfaceArea: number;
  mass: number;
  density: number;
  centerOfMass: Vec3;
  covarianceMatrix: [Vec3, Vec3, Vec3];
  inertiaTensor: {
    I_11: number;
    I_22: number;
    I_33: number;
    I_21: number;
    I_31: number;
    I_32: number;
  };
  inertiaMatrix: [Vec3, Vec3, Vec3];
  crossSectionArea: {
    yz: number;
    xz: number;
    xy: number;
  };
}

export interface StepSolidMesh {
  name: string;
  solidId: string;
  vertices: Float32Array;
  positions: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
  triangleCount: number;
  vertexCount: number;
  faceCount: number;
  faces: StepFacePatch[];
  surfaceTypes: string[];
  boundingBox: { min: Vec3; max: Vec3 };
  isWatertight: boolean;
  solids: StepSolidMesh[];
  color?: [number, number, number] | number[] | undefined;
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale3(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/**
 * Splits a top-level comma-separated STEP argument string, respecting nested parentheses and strings.
 */
export function splitStepArgs(argsStr: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  for (let i = 0; i < argsStr.length; i++) {
    const ch = argsStr[i]!;
    if (ch === "'") {
      if (inString && argsStr[i + 1] === "'") {
        i++;
        continue;
      }
      inString = !inString;
    } else if (!inString) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        result.push(argsStr.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = argsStr.slice(start).trim();
  if (tail.length > 0) result.push(tail);
  return result;
}

export function computeMeshBoundingBox(vertices: ArrayLike<number>): { min: Vec3; max: Vec3 } {
  if (vertices.length < 3) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    const x = vertices[i]!;
    const y = vertices[i + 1]!;
    const z = vertices[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  };
}

/**
 * Computes exact closed-mesh polyhedral volume $V = \frac{1}{6}\sum_k \vec{v}_{k,0}\cdot(\vec{v}_{k,1}\times\vec{v}_{k,2})$,
 * center of mass $\vec{r}_{\text{com}}$, and $3\times 3$ covariance / inertia tensor $\mathbf{I}$
 * from a tessellated `StepSolidMesh` or triangle mesh via the Divergence Theorem (Mirtich 1996).
 */
export function computeMeshMassProperties(
  mesh:
    | StepSolidMesh
    | {
        vertices: Float32Array | number[];
        indices: Uint32Array | number[];
        boundingBox?: { min: Vec3; max: Vec3 } | undefined;
      },
  densityOrOptions?:
    | number
    | {
        density?: number | undefined;
        lengthScale?: number | undefined;
      },
): StepMeshMassProperties {
  const isNumberOpt = typeof densityOrOptions === "number";
  const density = isNumberOpt ? densityOrOptions : (densityOrOptions?.density ?? 2700.0);
  const lengthScale = isNumberOpt ? 1.0 : (densityOrOptions?.lengthScale ?? 1.0);

  const verts = mesh.vertices;
  const indices = mesh.indices;
  const triCount = Math.floor(indices.length / 3);
  const bbox = mesh.boundingBox ?? computeMeshBoundingBox(verts);

  const cleanZero = (x: number): number => (Math.abs(x) < 1e-12 ? 0 : x);

  if (triCount === 0 || verts.length < 9) {
    return {
      volume: 0,
      surfaceArea: 0,
      mass: 0,
      density,
      centerOfMass: [0, 0, 0],
      covarianceMatrix: [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ],
      inertiaTensor: { I_11: 0, I_22: 0, I_33: 0, I_21: 0, I_31: 0, I_32: 0 },
      inertiaMatrix: [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ],
      crossSectionArea: { yz: 0, xz: 0, xy: 0 },
    };
  }

  // Pass 1: Extract scaled triangles, compute surface area, directional projected areas, and area-weighted centroid
  const tris: { v0: Vec3; v1: Vec3; v2: Vec3; area: number }[] = [];
  let surfaceArea = 0;
  let projAbsX = 0;
  let projAbsY = 0;
  let projAbsZ = 0;
  let projSignedX = 0;
  let projSignedY = 0;
  let projSignedZ = 0;
  let surfCx = 0;
  let surfCy = 0;
  let surfCz = 0;

  for (let t = 0; t < triCount; t++) {
    const i0 = indices[t * 3]! * 3;
    const i1 = indices[t * 3 + 1]! * 3;
    const i2 = indices[t * 3 + 2]! * 3;
    const v0: Vec3 = [verts[i0]! * lengthScale, verts[i0 + 1]! * lengthScale, verts[i0 + 2]! * lengthScale];
    const v1: Vec3 = [verts[i1]! * lengthScale, verts[i1 + 1]! * lengthScale, verts[i1 + 2]! * lengthScale];
    const v2: Vec3 = [verts[i2]! * lengthScale, verts[i2 + 1]! * lengthScale, verts[i2 + 2]! * lengthScale];

    const e1 = sub3(v1, v0);
    const e2 = sub3(v2, v0);
    const cross = cross3(e1, e2);
    const area2 = Math.hypot(cross[0], cross[1], cross[2]);
    const area = 0.5 * area2;
    if (area <= 1e-16) continue;

    tris.push({ v0, v1, v2, area });
    surfaceArea += area;
    projAbsX += 0.5 * Math.abs(cross[0]);
    projAbsY += 0.5 * Math.abs(cross[1]);
    projAbsZ += 0.5 * Math.abs(cross[2]);
    projSignedX += 0.5 * cross[0];
    projSignedY += 0.5 * cross[1];
    projSignedZ += 0.5 * cross[2];

    surfCx += area * ((v0[0] + v1[0] + v2[0]) / 3);
    surfCy += area * ((v0[1] + v1[1] + v2[1]) / 3);
    surfCz += area * ((v0[2] + v1[2] + v2[2]) / 3);
  }

  const surfCentroid: Vec3 =
    surfaceArea > 1e-16 ? [surfCx / surfaceArea, surfCy / surfaceArea, surfCz / surfaceArea] : [0, 0, 0];

  // Pass 2: Divergence Theorem Volume V = (1/6) * sum_k v_{k,0} . (v_{k,1} x v_{k,2})
  let signedVolOrigin = 0;
  let absVolRel = 0;
  let comOriginX = 0;
  let comOriginY = 0;
  let comOriginZ = 0;
  let comRelX = 0;
  let comRelY = 0;
  let comRelZ = 0;

  for (const { v0, v1, v2 } of tris) {
    const dv = dot3(v0, cross3(v1, v2)) / 6.0;
    signedVolOrigin += dv;
    comOriginX += dv * 0.25 * (v0[0] + v1[0] + v2[0]);
    comOriginY += dv * 0.25 * (v0[1] + v1[1] + v2[1]);
    comOriginZ += dv * 0.25 * (v0[2] + v1[2] + v2[2]);

    const u0 = sub3(v0, surfCentroid);
    const u1 = sub3(v1, surfCentroid);
    const u2 = sub3(v2, surfCentroid);
    const dvRel = dot3(u0, cross3(u1, u2)) / 6.0;
    const dvAbs = Math.abs(dvRel);
    absVolRel += dvAbs;
    comRelX += dvAbs * (surfCentroid[0] + 0.25 * (u0[0] + u1[0] + u2[0]));
    comRelY += dvAbs * (surfCentroid[1] + 0.25 * (u0[1] + u1[1] + u2[1]));
    comRelZ += dvAbs * (surfCentroid[2] + 0.25 * (u0[2] + u1[2] + u2[2]));
  }

  const isConsistentOrientation = Math.abs(signedVolOrigin) >= 0.2 * absVolRel && Math.abs(signedVolOrigin) > 1e-12;
  let volume: number;
  let centerOfMass: Vec3;
  let useRelativeOutward = false;
  let volSign = 1;

  if (isConsistentOrientation) {
    volSign = signedVolOrigin >= 0 ? 1 : -1;
    volume = Math.abs(signedVolOrigin);
    centerOfMass = [
      cleanZero(comOriginX / signedVolOrigin),
      cleanZero(comOriginY / signedVolOrigin),
      cleanZero(comOriginZ / signedVolOrigin),
    ];
  } else if (absVolRel > 1e-12) {
    useRelativeOutward = true;
    volume = absVolRel;
    centerOfMass = [cleanZero(comRelX / absVolRel), cleanZero(comRelY / absVolRel), cleanZero(comRelZ / absVolRel)];
  } else {
    const bMin = scale3(bbox.min, lengthScale);
    const bMax = scale3(bbox.max, lengthScale);
    const thickness = Math.max(
      1e-3,
      Math.min(Math.max(1e-3, bMax[0] - bMin[0]), Math.max(1e-3, bMax[1] - bMin[1]), Math.max(1e-3, bMax[2] - bMin[2])),
    );
    volume = surfaceArea * thickness;
    centerOfMass = [cleanZero(surfCentroid[0]), cleanZero(surfCentroid[1]), cleanZero(surfCentroid[2])];
  }

  // Pass 3: Canonical 3x3 Second-Moment Covariance Matrix C about Center of Mass
  const C: [[number, number, number], [number, number, number], [number, number, number]] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  for (let idx = 0; idx < tris.length; idx++) {
    const { v0, v1, v2 } = tris[idx]!;
    const a = sub3(v0, centerOfMass);
    const b = sub3(v1, centerOfMass);
    const c = sub3(v2, centerOfMass);
    const wk = useRelativeOutward ? Math.abs(dot3(a, cross3(b, c)) / 6.0) : volSign * (dot3(a, cross3(b, c)) / 6.0);
    const factor = wk / 20.0;
    const s: Vec3 = [a[0] + b[0] + c[0], a[1] + b[1] + c[1], a[2] + b[2] + c[2]];

    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        C[i]![j]! += factor * (a[i]! * a[j]! + b[i]! * b[j]! + c[i]! * c[j]! + s[i]! * s[j]!);
      }
    }
  }

  const mass = volume * density;
  const I_11 = cleanZero(density * (C[1][1] + C[2][2]));
  const I_22 = cleanZero(density * (C[0][0] + C[2][2]));
  const I_33 = cleanZero(density * (C[0][0] + C[1][1]));
  const I_21 = cleanZero(-density * C[0][1]);
  const I_31 = cleanZero(-density * C[0][2]);
  const I_32 = cleanZero(-density * C[1][2]);

  const covarianceMatrix: [Vec3, Vec3, Vec3] = [
    [cleanZero(C[0][0]), cleanZero(C[0][1]), cleanZero(C[0][2])],
    [cleanZero(C[1][0]), cleanZero(C[1][1]), cleanZero(C[1][2])],
    [cleanZero(C[2][0]), cleanZero(C[2][1]), cleanZero(C[2][2])],
  ];

  const inertiaMatrix: [Vec3, Vec3, Vec3] = [
    [I_11, I_21, I_31],
    [I_21, I_22, I_32],
    [I_31, I_32, I_33],
  ];

  const crossSectionArea = {
    yz: Math.max(0.5 * projAbsX, Math.abs(projSignedX)),
    xz: Math.max(0.5 * projAbsY, Math.abs(projSignedY)),
    xy: Math.max(0.5 * projAbsZ, Math.abs(projSignedZ)),
  };

  return {
    volume,
    surfaceArea,
    mass,
    density,
    centerOfMass,
    covarianceMatrix,
    inertiaTensor: {
      I_11,
      I_22,
      I_33,
      I_21,
      I_31,
      I_32,
    },
    inertiaMatrix,
    crossSectionArea,
  };
}
