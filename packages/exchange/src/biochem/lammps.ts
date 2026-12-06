// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * LAMMPS Molecular Dynamics Input Script & Data File Parser, Serializer,
 * Physical Validator (density, charge neutrality, unit-aware timestep),
 * and Periodic Minimum-Image Lennard-Jones 12-6 Velocity-Verlet Reference Stepper.
 */

export interface LammpsCommand {
  keyword: string;
  args: string[];
}

export interface LammpsInputScript {
  units: "lj" | "real" | "metal" | "si" | "cgs" | "electron" | "micro" | "nano" | string;
  atomStyle: string;
  dimension: number;
  boundary: [string, string, string];
  commands: LammpsCommand[];
  pairStyle?: string;
  pairCoeffs: Array<{ i: string; j: string; args: string[] }>;
  masses: Record<number, number>;
  timestep?: number;
  readDataFile?: string;
  runSteps?: number;
}

export interface LammpsBoxBounds {
  xlo: number;
  xhi: number;
  ylo: number;
  yhi: number;
  zlo: number;
  zhi: number;
  xy?: number;
  xz?: number;
  yz?: number;
}

export interface LammpsAtom {
  id: number;
  molId?: number;
  type: number;
  charge?: number;
  x: number;
  y: number;
  z: number;
  vx?: number;
  vy?: number;
  vz?: number;
}

export interface LammpsBondedEntry {
  id: number;
  type: number;
  atoms: number[];
}

export interface LammpsDataFile {
  comment: string;
  atomStyle: string;
  atomTypes: number;
  bondTypes: number;
  angleTypes: number;
  dihedralTypes: number;
  improperTypes: number;
  box: LammpsBoxBounds;
  masses: Record<number, number>;
  atoms: LammpsAtom[];
  bonds: LammpsBondedEntry[];
  angles: LammpsBondedEntry[];
  dihedrals: LammpsBondedEntry[];
  impropers: LammpsBondedEntry[];
}

export interface LammpsValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface LammpsValidationResult {
  valid: boolean;
  boxVolume: number;
  numberDensity: number;
  massDensity: number;
  netCharge: number;
  issues: LammpsValidationIssue[];
}

export interface LammpsTrajectorySummary {
  steps: number;
  dt: number;
  initialPotentialEnergy: number;
  finalPotentialEnergy: number;
  initialKineticEnergy: number;
  finalKineticEnergy: number;
  initialTotalEnergy: number;
  finalTotalEnergy: number;
  maxRelativeEnergyDrift: number;
  finalPositions: Array<[number, number, number]>;
}

// ── Input Script Parser & Serializer ────────────────────────────────────

export function parseLammpsInput(scriptText: string): LammpsInputScript {
  const rawLines = scriptText.replace(/\r\n/g, "\n").split("\n");
  const joined: string[] = [];
  let buf = "";
  for (const raw of rawLines) {
    const noComment = raw.replace(/#.*$/, "").trim();
    if (!noComment) {
      if (buf) {
        joined.push(buf.trim());
        buf = "";
      }
      continue;
    }
    if (noComment.endsWith("&")) {
      buf += noComment.slice(0, -1) + " ";
    } else {
      buf += noComment;
      joined.push(buf.trim());
      buf = "";
    }
  }
  if (buf.trim()) joined.push(buf.trim());

  const parsed: LammpsInputScript = {
    units: "lj",
    atomStyle: "atomic",
    dimension: 3,
    boundary: ["p", "p", "p"],
    commands: [],
    pairCoeffs: [],
    masses: {},
  };

  for (const line of joined) {
    const tokens = line.split(/\s+/).filter(Boolean);
    const kw = tokens[0];
    if (!kw) continue;
    const args = tokens.slice(1);
    parsed.commands.push({ keyword: kw, args });

    if (kw === "units" && args[0]) parsed.units = args[0];
    else if (kw === "atom_style" && args[0]) parsed.atomStyle = args[0];
    else if (kw === "dimension" && args[0]) parsed.dimension = Number(args[0]);
    else if (kw === "boundary" && args.length >= 3) parsed.boundary = [args[0]!, args[1]!, args[2]!];
    else if (kw === "read_data" && args[0]) parsed.readDataFile = args[0];
    else if (kw === "pair_style" && args.length > 0) parsed.pairStyle = args.join(" ");
    else if (kw === "pair_coeff" && args.length >= 2) {
      parsed.pairCoeffs.push({ i: args[0]!, j: args[1]!, args: args.slice(2) });
    } else if (kw === "mass" && args.length >= 2) {
      parsed.masses[Number(args[0])] = Number(args[1]);
    } else if (kw === "timestep" && args[0]) {
      parsed.timestep = Number(args[0]);
    } else if (kw === "run" && args[0]) {
      parsed.runSteps = Number(args[0]);
    }
  }

  return parsed;
}

export function serializeLammpsInput(script: LammpsInputScript): string {
  if (script.commands.length > 0) {
    return (
      script.commands.map((c) => (c.args.length > 0 ? `${c.keyword} ${c.args.join(" ")}` : c.keyword)).join("\n") + "\n"
    );
  }
  const lines = [
    `units ${script.units}`,
    `atom_style ${script.atomStyle}`,
    `dimension ${script.dimension}`,
    `boundary ${script.boundary.join(" ")}`,
  ];
  if (script.readDataFile) lines.push(`read_data ${script.readDataFile}`);
  if (script.pairStyle) lines.push(`pair_style ${script.pairStyle}`);
  for (const pc of script.pairCoeffs) lines.push(`pair_coeff ${pc.i} ${pc.j} ${pc.args.join(" ")}`);
  for (const [t, m] of Object.entries(script.masses)) lines.push(`mass ${t} ${m}`);
  if (script.timestep !== undefined) lines.push(`timestep ${script.timestep}`);
  if (script.runSteps !== undefined) lines.push(`run ${script.runSteps}`);
  return lines.join("\n") + "\n";
}

// ── Data File Parser & Serializer ───────────────────────────────────────

const SECTION_NAMES = new Set([
  "Masses",
  "Atoms",
  "Velocities",
  "Bonds",
  "Angles",
  "Dihedrals",
  "Impropers",
  "Pair Coeffs",
  "Bond Coeffs",
  "Angle Coeffs",
]);

export function parseLammpsData(text: string, defaultAtomStyle = "full"): LammpsDataFile {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const comment = lines[0]?.trim() ?? "LAMMPS data file";

  const data: LammpsDataFile = {
    comment,
    atomStyle: defaultAtomStyle,
    atomTypes: 0,
    bondTypes: 0,
    angleTypes: 0,
    dihedralTypes: 0,
    improperTypes: 0,
    box: { xlo: 0, xhi: 1, ylo: 0, yhi: 1, zlo: 0, zhi: 1 },
    masses: {},
    atoms: [],
    bonds: [],
    angles: [],
    dihedrals: [],
    impropers: [],
  };

  let currentSection = "";
  const atomById = new Map<number, LammpsAtom>();

  for (let idx = 1; idx < lines.length; idx++) {
    const raw = lines[idx]!;
    const hashIdx = raw.indexOf("#");
    const sectionHint = hashIdx >= 0 ? raw.slice(hashIdx + 1).trim() : "";
    const line = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
    if (!line) continue;

    if (SECTION_NAMES.has(line)) {
      currentSection = line;
      if (line === "Atoms" && sectionHint) data.atomStyle = sectionHint;
      continue;
    }

    if (!currentSection) {
      if (/\batom types$/.test(line)) data.atomTypes = Number(line.split(/\s+/)[0]);
      else if (/\bbond types$/.test(line)) data.bondTypes = Number(line.split(/\s+/)[0]);
      else if (/\bangle types$/.test(line)) data.angleTypes = Number(line.split(/\s+/)[0]);
      else if (/\bdihedral types$/.test(line)) data.dihedralTypes = Number(line.split(/\s+/)[0]);
      else if (/\bimproper types$/.test(line)) data.improperTypes = Number(line.split(/\s+/)[0]);
      else if (/\bxlo\s+xhi$/.test(line)) {
        const [lo, hi] = line.split(/\s+/).map(Number);
        data.box.xlo = lo!;
        data.box.xhi = hi!;
      } else if (/\bylo\s+yhi$/.test(line)) {
        const [lo, hi] = line.split(/\s+/).map(Number);
        data.box.ylo = lo!;
        data.box.yhi = hi!;
      } else if (/\bzlo\s+zhi$/.test(line)) {
        const [lo, hi] = line.split(/\s+/).map(Number);
        data.box.zlo = lo!;
        data.box.zhi = hi!;
      } else if (/\bxy\s+xz\s+yz$/.test(line)) {
        const [xy, xz, yz] = line.split(/\s+/).map(Number);
        data.box.xy = xy!;
        data.box.xz = xz!;
        data.box.yz = yz!;
      }
      continue;
    }

    const parts = line.split(/\s+/).map(Number);
    if (currentSection === "Masses" && parts.length >= 2) {
      data.masses[parts[0]!] = parts[1]!;
    } else if (currentSection === "Atoms" && parts.length >= 5) {
      const id = parts[0]!;
      let atom: LammpsAtom;
      if (data.atomStyle === "atomic" || parts.length === 5) {
        atom = { id, type: parts[1]!, x: parts[2]!, y: parts[3]!, z: parts[4]! };
      } else if (data.atomStyle === "charge" || parts.length === 6) {
        atom = { id, type: parts[1]!, charge: parts[2]!, x: parts[3]!, y: parts[4]!, z: parts[5]! };
      } else {
        // full: id mol type q x y z
        atom = {
          id,
          molId: parts[1]!,
          type: parts[2]!,
          charge: parts[3]!,
          x: parts[4]!,
          y: parts[5]!,
          z: parts[6]!,
        };
      }
      atomById.set(id, atom);
      data.atoms.push(atom);
    } else if (currentSection === "Velocities" && parts.length >= 4) {
      const atom = atomById.get(parts[0]!);
      if (atom) {
        atom.vx = parts[1]!;
        atom.vy = parts[2]!;
        atom.vz = parts[3]!;
      }
    } else if (currentSection === "Bonds" && parts.length >= 4) {
      data.bonds.push({ id: parts[0]!, type: parts[1]!, atoms: [parts[2]!, parts[3]!] });
    } else if (currentSection === "Angles" && parts.length >= 5) {
      data.angles.push({ id: parts[0]!, type: parts[1]!, atoms: [parts[2]!, parts[3]!, parts[4]!] });
    } else if (currentSection === "Dihedrals" && parts.length >= 6) {
      data.dihedrals.push({ id: parts[0]!, type: parts[1]!, atoms: [parts[2]!, parts[3]!, parts[4]!, parts[5]!] });
    } else if (currentSection === "Impropers" && parts.length >= 6) {
      data.impropers.push({ id: parts[0]!, type: parts[1]!, atoms: [parts[2]!, parts[3]!, parts[4]!, parts[5]!] });
    }
  }

  if (data.atomTypes === 0) {
    data.atomTypes = Math.max(Object.keys(data.masses).length, ...data.atoms.map((a) => a.type), 0);
  }
  return data;
}

export function serializeLammpsData(data: LammpsDataFile): string {
  const lines: string[] = [data.comment || "LAMMPS data file", ""];
  lines.push(`${data.atoms.length} atoms`);
  if (data.bonds.length > 0) lines.push(`${data.bonds.length} bonds`);
  if (data.angles.length > 0) lines.push(`${data.angles.length} angles`);
  if (data.dihedrals.length > 0) lines.push(`${data.dihedrals.length} dihedrals`);
  if (data.impropers.length > 0) lines.push(`${data.impropers.length} impropers`);
  lines.push("");
  lines.push(`${data.atomTypes} atom types`);
  if (data.bondTypes > 0) lines.push(`${data.bondTypes} bond types`);
  if (data.angleTypes > 0) lines.push(`${data.angleTypes} angle types`);
  if (data.dihedralTypes > 0) lines.push(`${data.dihedralTypes} dihedral types`);
  if (data.improperTypes > 0) lines.push(`${data.improperTypes} improper types`);
  lines.push("");
  lines.push(`${data.box.xlo} ${data.box.xhi} xlo xhi`);
  lines.push(`${data.box.ylo} ${data.box.yhi} ylo yhi`);
  lines.push(`${data.box.zlo} ${data.box.zhi} zlo zhi`);
  if (data.box.xy !== undefined && data.box.xz !== undefined && data.box.yz !== undefined) {
    lines.push(`${data.box.xy} ${data.box.xz} ${data.box.yz} xy xz yz`);
  }

  const massKeys = Object.keys(data.masses)
    .map(Number)
    .sort((a, b) => a - b);
  if (massKeys.length > 0) {
    lines.push("", "Masses", "");
    for (const k of massKeys) lines.push(`${k} ${data.masses[k]}`);
  }

  if (data.atoms.length > 0) {
    lines.push("", `Atoms # ${data.atomStyle}`, "");
    for (const a of data.atoms) {
      if (data.atomStyle === "atomic") {
        lines.push(`${a.id} ${a.type} ${a.x} ${a.y} ${a.z}`);
      } else if (data.atomStyle === "charge") {
        lines.push(`${a.id} ${a.type} ${a.charge ?? 0} ${a.x} ${a.y} ${a.z}`);
      } else {
        lines.push(`${a.id} ${a.molId ?? 1} ${a.type} ${a.charge ?? 0} ${a.x} ${a.y} ${a.z}`);
      }
    }
  }

  const hasVel = data.atoms.some((a) => a.vx !== undefined && a.vy !== undefined && a.vz !== undefined);
  if (hasVel) {
    lines.push("", "Velocities", "");
    for (const a of data.atoms) lines.push(`${a.id} ${a.vx ?? 0} ${a.vy ?? 0} ${a.vz ?? 0}`);
  }

  const writeBonded = (title: string, items: readonly LammpsBondedEntry[]) => {
    if (items.length === 0) return;
    lines.push("", title, "");
    for (const b of items) lines.push(`${b.id} ${b.type} ${b.atoms.join(" ")}`);
  };
  writeBonded("Bonds", data.bonds);
  writeBonded("Angles", data.angles);
  writeBonded("Dihedrals", data.dihedrals);
  writeBonded("Impropers", data.impropers);

  return lines.join("\n") + "\n";
}

// ── Validator & Reference Lennard-Jones Velocity-Verlet Stepper ─────────

export function validateLammpsSimulation(input: LammpsInputScript, data?: LammpsDataFile): LammpsValidationResult {
  const issues: LammpsValidationIssue[] = [];
  const dt = input.timestep;
  if (dt !== undefined) {
    if (dt <= 0) {
      issues.push({
        severity: "error",
        code: "LAMMPS_NONPOSITIVE_TIMESTEP",
        message: `Timestep ${dt} must be positive.`,
      });
    } else if (input.units === "real" && dt > 2.5) {
      issues.push({
        severity: "warning",
        code: "LAMMPS_TIMESTEP_STABILITY",
        message: `Timestep ${dt} fs exceeds 2.5 fs stability guideline for 'real' units.`,
      });
    } else if (input.units === "metal" && dt > 0.0025) {
      issues.push({
        severity: "warning",
        code: "LAMMPS_TIMESTEP_STABILITY",
        message: `Timestep ${dt} ps exceeds 0.0025 ps stability guideline for 'metal' units.`,
      });
    } else if (input.units === "lj" && dt > 0.01) {
      issues.push({
        severity: "warning",
        code: "LAMMPS_TIMESTEP_STABILITY",
        message: `Timestep ${dt} tau exceeds 0.01 tau stability guideline for 'lj' units.`,
      });
    }
  }

  let boxVolume = 0;
  let numberDensity = 0;
  let massDensity = 0;
  let netCharge = 0;

  if (data) {
    const Lx = data.box.xhi - data.box.xlo;
    const Ly = data.box.yhi - data.box.ylo;
    const Lz = data.box.zhi - data.box.zlo;
    if (Lx <= 0 || Ly <= 0 || Lz <= 0) {
      issues.push({
        severity: "error",
        code: "LAMMPS_INVALID_BOX",
        message: "Simulation box dimensions must be positive.",
      });
    } else {
      boxVolume = Lx * Ly * Lz;
      numberDensity = data.atoms.length / boxVolume;
    }

    const combinedMasses: Record<number, number> = { ...data.masses, ...input.masses };
    let totalMass = 0;
    for (const a of data.atoms) {
      if (combinedMasses[a.type] === undefined || combinedMasses[a.type]! <= 0) {
        issues.push({
          severity: "error",
          code: "LAMMPS_MISSING_MASS",
          message: `Missing positive mass for atom type ${a.type}.`,
        });
        break;
      }
      totalMass += combinedMasses[a.type]!;
      netCharge += a.charge ?? 0;
    }
    if (boxVolume > 0) massDensity = totalMass / boxVolume;

    if (Math.abs(netCharge) > 1e-4) {
      issues.push({
        severity: "warning",
        code: "LAMMPS_NON_NEUTRAL_CHARGE",
        message: `System net charge is ${netCharge.toFixed(4)} (expected ~0 for periodic electrostatics).`,
      });
    }

    for (let t = 1; t <= data.atomTypes; t++) {
      const covered = input.pairCoeffs.some(
        (pc) => (pc.i === "*" || Number(pc.i) === t) && (pc.j === "*" || Number(pc.j) === t),
      );
      if (input.pairStyle && !covered) {
        issues.push({
          severity: "warning",
          code: "LAMMPS_MISSING_PAIR_COEFF",
          message: `No pair_coeff covers atom type ${t}.`,
        });
      }
    }
  }

  return {
    valid: !issues.some((i) => i.severity === "error"),
    boxVolume,
    numberDensity,
    massDensity,
    netCharge,
    issues,
  };
}

/**
 * Periodic minimum-image Lennard-Jones 12-6 NVE Velocity-Verlet integrator in reduced units.
 */
export function runLammpsLjStep(
  data: LammpsDataFile,
  opts: { epsilon: number; sigma: number; cutoff: number; dt: number; steps: number },
): LammpsTrajectorySummary {
  const n = data.atoms.length;
  const Lx = data.box.xhi - data.box.xlo;
  const Ly = data.box.yhi - data.box.ylo;
  const Lz = data.box.zhi - data.box.zlo;
  const rc2 = opts.cutoff * opts.cutoff;
  const sig2 = opts.sigma * opts.sigma;
  const invSig2 = 1 / sig2;

  const r = new Float64Array(n * 3);
  const v = new Float64Array(n * 3);
  const f = new Float64Array(n * 3);
  const m = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const a = data.atoms[i]!;
    r[i * 3] = a.x;
    r[i * 3 + 1] = a.y;
    r[i * 3 + 2] = a.z;
    v[i * 3] = a.vx ?? 0;
    v[i * 3 + 1] = a.vy ?? 0;
    v[i * 3 + 2] = a.vz ?? 0;
    m[i] = Math.max(1e-6, data.masses[a.type] ?? 1);
  }

  const computeForces = (): number => {
    f.fill(0);
    let pe = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = r[i * 3]! - r[j * 3]!;
        let dy = r[i * 3 + 1]! - r[j * 3 + 1]!;
        let dz = r[i * 3 + 2]! - r[j * 3 + 2]!;
        dx -= Lx * Math.round(dx / Lx);
        dy -= Ly * Math.round(dy / Ly);
        dz -= Lz * Math.round(dz / Lz);
        const r2 = dx * dx + dy * dy + dz * dz;
        if (r2 < rc2 && r2 > 1e-12) {
          const sr2 = sig2 / r2;
          const sr6 = sr2 * sr2 * sr2;
          const sr12 = sr6 * sr6;
          pe += 4 * opts.epsilon * (sr12 - sr6);
          const fMagOverR = 24 * opts.epsilon * invSig2 * sr2 * (2 * sr12 - sr6);
          const fx = fMagOverR * dx;
          const fy = fMagOverR * dy;
          const fz = fMagOverR * dz;
          f[i * 3] = f[i * 3]! + fx;
          f[i * 3 + 1] = f[i * 3 + 1]! + fy;
          f[i * 3 + 2] = f[i * 3 + 2]! + fz;
          f[j * 3] = f[j * 3]! - fx;
          f[j * 3 + 1] = f[j * 3 + 1]! - fy;
          f[j * 3 + 2] = f[j * 3 + 2]! - fz;
        }
      }
    }
    return pe;
  };

  const computeKe = (): number => {
    let ke = 0;
    for (let i = 0; i < n; i++) {
      const vx = v[i * 3]!;
      const vy = v[i * 3 + 1]!;
      const vz = v[i * 3 + 2]!;
      ke += 0.5 * m[i]! * (vx * vx + vy * vy + vz * vz);
    }
    return ke;
  };

  let pe = computeForces();
  let ke = computeKe();
  const initialPotentialEnergy = pe;
  const initialKineticEnergy = ke;
  const initialTotalEnergy = pe + ke;
  let maxRelativeEnergyDrift = 0;
  const dt = opts.dt;

  for (let s = 0; s < opts.steps; s++) {
    for (let i = 0; i < n; i++) {
      const invM = 1 / m[i]!;
      for (let d = 0; d < 3; d++) {
        v[i * 3 + d] = v[i * 3 + d]! + 0.5 * dt * f[i * 3 + d]! * invM;
        r[i * 3 + d] = r[i * 3 + d]! + dt * v[i * 3 + d]!;
      }
    }
    pe = computeForces();
    for (let i = 0; i < n; i++) {
      const invM = 1 / m[i]!;
      for (let d = 0; d < 3; d++) {
        v[i * 3 + d] = v[i * 3 + d]! + 0.5 * dt * f[i * 3 + d]! * invM;
      }
    }
    ke = computeKe();
    const total = pe + ke;
    const denom = Math.max(1e-9, Math.abs(initialTotalEnergy));
    maxRelativeEnergyDrift = Math.max(maxRelativeEnergyDrift, Math.abs(total - initialTotalEnergy) / denom);
  }

  const finalPositions: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i++) {
    finalPositions.push([r[i * 3]!, r[i * 3 + 1]!, r[i * 3 + 2]!]);
  }

  return {
    steps: opts.steps,
    dt,
    initialPotentialEnergy,
    finalPotentialEnergy: pe,
    initialKineticEnergy,
    finalKineticEnergy: ke,
    initialTotalEnergy,
    finalTotalEnergy: pe + ke,
    maxRelativeEnergyDrift,
    finalPositions,
  };
}
