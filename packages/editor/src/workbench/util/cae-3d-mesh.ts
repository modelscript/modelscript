// SPDX-License-Identifier: AGPL-3.0-or-later

function encodePolyDataVtk(
  positions: number[],
  triangles: number[],
  scalarName: string,
  scalars: number[],
): Uint8Array {
  const ptCount = Math.floor(positions.length / 3);
  const triCount = Math.floor(triangles.length / 3);
  const coordStrs: string[] = [];
  const scalarStrs: string[] = [];
  const connStrs: string[] = [];
  const offsetStrs: string[] = [];

  for (let i = 0; i < ptCount; i++) {
    coordStrs.push(
      `${positions[i * 3]!.toFixed(4)} ${positions[i * 3 + 1]!.toFixed(4)} ${positions[i * 3 + 2]!.toFixed(4)}`,
    );
    scalarStrs.push((scalars[i] ?? 0).toFixed(4));
  }
  for (let t = 0; t < triCount; t++) {
    connStrs.push(`${triangles[t * 3]} ${triangles[t * 3 + 1]} ${triangles[t * 3 + 2]}`);
    offsetStrs.push(String((t + 1) * 3));
  }

  const xml = `<VTKFile type="PolyData" version="1.0">
  <PolyData>
    <Piece NumberOfPoints="${ptCount}" NumberOfPolys="${triCount}">
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">
          ${coordStrs.join(" ")}
        </DataArray>
      </Points>
      <Polys>
        <DataArray type="Int32" Name="connectivity" format="ascii">
          ${connStrs.join(" ")}
        </DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">
          ${offsetStrs.join(" ")}
        </DataArray>
      </Polys>
      <PointData Scalars="${scalarName}">
        <DataArray type="Float32" Name="${scalarName}" format="ascii">
          ${scalarStrs.join(" ")}
        </DataArray>
      </PointData>
    </Piece>
  </PolyData>
</VTKFile>`;
  return new TextEncoder().encode(xml);
}

function naca0012HalfThickness(xc: number): number {
  const t = 0.14;
  const c = Math.max(0, Math.min(1, xc));
  return 5 * t * (0.2969 * Math.sqrt(c) - 0.126 * c - 0.3516 * c * c + 0.2843 * c * c * c - 0.1015 * c * c * c * c);
}

/**
 * Generates a clean 3D swept NACA 0012 wing surface VTK PolyData payload
 * colored by transonic surface Mach number.
 */
export function buildCfdAirfoilVtkBuffer(source: string): Uint8Array {
  const machMatch = /^\s*MACH_NUMBER\s*=\s*([0-9eE.+-]+)/im.exec(source);
  const aoaMatch = /^\s*AOA\s*=\s*([0-9eE.+-]+)/im.exec(source);
  const machInf = machMatch ? Math.max(0.1, Math.min(2.5, Number(machMatch[1]) || 0.8)) : 0.8;
  const aoaDeg = aoaMatch ? Math.max(-20, Math.min(25, Number(aoaMatch[1]) || 1.25)) : 1.25;
  const aoaRad = (aoaDeg * Math.PI) / 180;
  const cosA = Math.cos(-aoaRad);
  const sinA = Math.sin(-aoaRad);

  const chordSamples = 28;
  const ringCount = chordSamples * 2;
  const spanSlices = 14;
  const chordBase = 1.15;
  const spanTotal = 1.25;

  const positions: number[] = [];
  const scalars: number[] = [];
  const triangles: number[] = [];

  for (let iz = 0; iz <= spanSlices; iz++) {
    const sz = iz / spanSlices;
    const z = (sz - 0.5) * spanTotal;
    const taper = 1.0 - 0.24 * Math.abs(sz - 0.5) * 2;
    const sweepX = 0.22 * Math.abs(sz - 0.5) * 2;
    const localChord = chordBase * taper;

    for (let ip = 0; ip < ringCount; ip++) {
      const isUpper = ip < chordSamples;
      const frac = isUpper ? ip / chordSamples : 1 - (ip - chordSamples) / chordSamples;
      // Cosine clustering near leading edge
      const xc = 0.5 * (1 - Math.cos(Math.PI * frac));
      const yt = naca0012HalfThickness(xc) * localChord;
      const lx = (xc - 0.42) * localChord + sweepX;
      const ly = (isUpper ? yt : -yt) * 1.15;

      const rx = lx * cosA - ly * sinA;
      const ry = lx * sinA + ly * cosA + 0.48;
      positions.push(rx, ry, z);

      // Realistic surface Mach distribution (suction peak + shock drop on upper surface)
      const stagnation = Math.min(1, xc / 0.08);
      const suctionPeak = isUpper
        ? Math.exp(-Math.pow((xc - 0.28) / 0.22, 2)) * 0.58 * (1 + Math.max(0, aoaDeg) * 0.04)
        : Math.exp(-Math.pow((xc - 0.25) / 0.24, 2)) * 0.2;
      const shockDrop = isUpper && xc > 0.48 ? -0.18 * Math.min(1, (xc - 0.48) / 0.14) : 0;
      const mLocal = Math.max(0.12, machInf * (0.22 + 0.78 * stagnation + suctionPeak + shockDrop));
      scalars.push(mLocal);
    }
  }

  for (let iz = 0; iz < spanSlices; iz++) {
    const r0 = iz * ringCount;
    const r1 = (iz + 1) * ringCount;
    for (let ip = 0; ip < ringCount; ip++) {
      const next = (ip + 1) % ringCount;
      const a = r0 + ip;
      const b = r0 + next;
      const c = r1 + next;
      const d = r1 + ip;
      triangles.push(a, b, c, a, c, d);
    }
  }

  // Cap both wingtips cleanly
  for (const [sliceIdx, flip] of [
    [0, true],
    [spanSlices, false],
  ] as const) {
    const base = sliceIdx * ringCount;
    const centerIdx = positions.length / 3;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let cs = 0;
    for (let ip = 0; ip < ringCount; ip++) {
      cx += positions[(base + ip) * 3]!;
      cy += positions[(base + ip) * 3 + 1]!;
      cz += positions[(base + ip) * 3 + 2]!;
      cs += scalars[base + ip]!;
    }
    positions.push(cx / ringCount, cy / ringCount, cz / ringCount);
    scalars.push(cs / ringCount);
    for (let ip = 0; ip < ringCount; ip++) {
      const next = (ip + 1) % ringCount;
      if (flip) triangles.push(centerIdx, base + next, base + ip);
      else triangles.push(centerIdx, base + ip, base + next);
    }
  }

  return encodePolyDataVtk(positions, triangles, "Mach Number", scalars);
}

/**
 * Generates a clean 3D subdivided cantilever structural bracket VTK PolyData payload
 * colored by Von Mises stress with subtle bending deflection.
 */
export function buildFeaBracketVtkBuffer(source: string): Uint8Array {
  // Extract approximate aspect ratio from *NODE coordinates if available
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let nodeCount = 0;

  const nodeBlockMatch = /\*NODE[^\n]*\n([\s\S]*?)(?=\n\*|$)/i.exec(source);
  if (nodeBlockMatch?.[1]) {
    for (const line of nodeBlockMatch[1].split(/\r?\n/)) {
      const parts = line.split(",").map((p) => Number.parseFloat(p.trim()));
      if (parts.length >= 4 && parts.slice(1, 4).every((n) => Number.isFinite(n))) {
        const [, x, y, z] = parts;
        minX = Math.min(minX, x!);
        maxX = Math.max(maxX, x!);
        minY = Math.min(minY, y!);
        maxY = Math.max(maxY, y!);
        minZ = Math.min(minZ, z!);
        maxZ = Math.max(maxZ, z!);
        nodeCount++;
      }
    }
  }

  const rawDx = nodeCount >= 4 && maxX > minX ? maxX - minX : 0.12;
  const rawDy = nodeCount >= 4 && maxY > minY ? maxY - minY : 0.04;
  const rawDz = nodeCount >= 4 && maxZ > minZ ? maxZ - minZ : 0.025;
  const maxDim = Math.max(rawDx, rawDy, rawDz, 1e-6);
  const scale = 1.35 / maxDim;
  const lenX = Math.max(0.75, rawDx * scale);
  const lenY = Math.max(0.32, rawDy * scale);
  const lenZ = Math.max(0.28, rawDz * scale);

  const nx = 26;
  const ny = 10;
  const nz = 8;

  const positions: number[] = [];
  const scalars: number[] = [];
  const triangles: number[] = [];

  const evalPoint = (u: number, v: number, w: number): [number, number, number, number] => {
    // Cantilever beam: u=0 clamped root, u=1 free loaded tip
    const x = (u - 0.5) * lenX;
    // Euler-Bernoulli cantilever deflection curve: u^2 * (3 - u) / 2
    const bend = -0.14 * u * u * (3 - u) * 0.5;
    const y = (v - 0.5) * lenY + 0.48 + bend;
    const z = (w - 0.5) * lenZ;

    // Bending stress highest at root (1-u) and outer top/bottom fibers |2v-1|, plus shear web core
    const momentFactor = Math.max(0.05, 1 - u);
    const fiber = Math.abs(v - 0.5) * 2;
    const edgeBoost = 0.85 + 0.15 * Math.abs(w - 0.5) * 2;
    const vonMisesMpa = 8 + 195 * momentFactor * (0.28 + 0.72 * fiber) * edgeBoost;
    return [x, y, z, vonMisesMpa];
  };

  const addGridFace = (
    uSteps: number,
    vSteps: number,
    mapCoords: (a: number, b: number) => [number, number, number],
    flip: boolean,
  ) => {
    const base = positions.length / 3;
    for (let ia = 0; ia <= uSteps; ia++) {
      for (let ib = 0; ib <= vSteps; ib++) {
        const [u, v, w] = mapCoords(ia / uSteps, ib / vSteps);
        const [x, y, z, s] = evalPoint(u, v, w);
        positions.push(x, y, z);
        scalars.push(s);
      }
    }
    const stride = vSteps + 1;
    for (let ia = 0; ia < uSteps; ia++) {
      for (let ib = 0; ib < vSteps; ib++) {
        const p00 = base + ia * stride + ib;
        const p10 = base + (ia + 1) * stride + ib;
        const p11 = base + (ia + 1) * stride + (ib + 1);
        const p01 = base + ia * stride + (ib + 1);
        if (flip) triangles.push(p00, p11, p10, p00, p01, p11);
        else triangles.push(p00, p10, p11, p00, p11, p01);
      }
    }
  };

  addGridFace(nx, ny, (u, v) => [u, v, 1], false); // +Z front
  addGridFace(nx, ny, (u, v) => [u, v, 0], true); // -Z back
  addGridFace(nx, nz, (u, w) => [u, 1, w], true); // +Y top
  addGridFace(nx, nz, (u, w) => [u, 0, w], false); // -Y bottom
  addGridFace(ny, nz, (v, w) => [0, v, w], false); // -X clamped root
  addGridFace(ny, nz, (v, w) => [1, v, w], true); // +X free tip

  return encodePolyDataVtk(positions, triangles, "Von Mises Stress", scalars);
}
