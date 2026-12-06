// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared IUPAC periodic table, GAMESS namelist metadata, and MOPAC keyword tables.
 */

export interface ElementInfo {
  symbol: string;
  atomicNumber: number;
  atomicMass: number;
  name: string;
}

const RAW_ELEMENTS: ReadonlyArray<readonly [string, number, number, string]> = [
  ["H", 1, 1.008, "Hydrogen"],
  ["He", 2, 4.0026, "Helium"],
  ["Li", 3, 6.94, "Lithium"],
  ["Be", 4, 9.0122, "Beryllium"],
  ["B", 5, 10.81, "Boron"],
  ["C", 6, 12.011, "Carbon"],
  ["N", 7, 14.007, "Nitrogen"],
  ["O", 8, 15.999, "Oxygen"],
  ["F", 9, 18.998, "Fluorine"],
  ["Ne", 10, 20.18, "Neon"],
  ["Na", 11, 22.99, "Sodium"],
  ["Mg", 12, 24.305, "Magnesium"],
  ["Al", 13, 26.982, "Aluminum"],
  ["Si", 14, 28.085, "Silicon"],
  ["P", 15, 30.974, "Phosphorus"],
  ["S", 16, 32.06, "Sulfur"],
  ["Cl", 17, 35.45, "Chlorine"],
  ["Ar", 18, 39.948, "Argon"],
  ["K", 19, 39.098, "Potassium"],
  ["Ca", 20, 40.078, "Calcium"],
  ["Sc", 21, 44.956, "Scandium"],
  ["Ti", 22, 47.867, "Titanium"],
  ["V", 23, 50.942, "Vanadium"],
  ["Cr", 24, 51.996, "Chromium"],
  ["Mn", 25, 54.938, "Manganese"],
  ["Fe", 26, 55.845, "Iron"],
  ["Co", 27, 58.933, "Cobalt"],
  ["Ni", 28, 58.693, "Nickel"],
  ["Cu", 29, 63.546, "Copper"],
  ["Zn", 30, 65.38, "Zinc"],
  ["Ga", 31, 69.723, "Gallium"],
  ["Ge", 32, 72.63, "Germanium"],
  ["As", 33, 74.922, "Arsenic"],
  ["Se", 34, 78.971, "Selenium"],
  ["Br", 35, 79.904, "Bromine"],
  ["Kr", 36, 83.798, "Krypton"],
  ["Rb", 37, 85.468, "Rubidium"],
  ["Sr", 38, 87.62, "Strontium"],
  ["Y", 39, 88.906, "Yttrium"],
  ["Zr", 40, 91.224, "Zirconium"],
  ["Nb", 41, 92.906, "Niobium"],
  ["Mo", 42, 95.95, "Molybdenum"],
  ["Tc", 43, 98.0, "Technetium"],
  ["Ru", 44, 101.07, "Ruthenium"],
  ["Rh", 45, 102.91, "Rhodium"],
  ["Pd", 46, 106.42, "Palladium"],
  ["Ag", 47, 107.87, "Silver"],
  ["Cd", 48, 112.41, "Cadmium"],
  ["In", 49, 114.82, "Indium"],
  ["Sn", 50, 118.71, "Tin"],
  ["Sb", 51, 121.76, "Antimony"],
  ["Te", 52, 127.6, "Tellurium"],
  ["I", 53, 126.9, "Iodine"],
  ["Xe", 54, 131.29, "Xenon"],
  ["Cs", 55, 132.91, "Cesium"],
  ["Ba", 56, 137.33, "Barium"],
  ["La", 57, 138.91, "Lanthanum"],
  ["Ce", 58, 140.12, "Cerium"],
  ["Pr", 59, 140.91, "Praseodymium"],
  ["Nd", 60, 144.24, "Neodymium"],
  ["Pm", 61, 145.0, "Promethium"],
  ["Sm", 62, 150.36, "Samarium"],
  ["Eu", 63, 151.96, "Europium"],
  ["Gd", 64, 157.25, "Gadolinium"],
  ["Tb", 65, 158.93, "Terbium"],
  ["Dy", 66, 162.5, "Dysprosium"],
  ["Ho", 67, 164.93, "Holmium"],
  ["Er", 68, 167.26, "Erbium"],
  ["Tm", 69, 168.93, "Thulium"],
  ["Yb", 70, 173.05, "Ytterbium"],
  ["Lu", 71, 174.97, "Lutetium"],
  ["Hf", 72, 178.49, "Hafnium"],
  ["Ta", 73, 180.95, "Tantalum"],
  ["W", 74, 183.84, "Tungsten"],
  ["Re", 75, 186.21, "Rhenium"],
  ["Os", 76, 190.23, "Osmium"],
  ["Ir", 77, 192.22, "Iridium"],
  ["Pt", 78, 195.08, "Platinum"],
  ["Au", 79, 196.97, "Gold"],
  ["Hg", 80, 200.59, "Mercury"],
  ["Tl", 81, 204.38, "Thallium"],
  ["Pb", 82, 207.2, "Lead"],
  ["Bi", 83, 208.98, "Bismuth"],
  ["Po", 84, 209.0, "Polonium"],
  ["At", 85, 210.0, "Astatine"],
  ["Rn", 86, 222.0, "Radon"],
  ["Fr", 87, 223.0, "Francium"],
  ["Ra", 88, 226.0, "Radium"],
  ["Ac", 89, 227.0, "Actinium"],
  ["Th", 90, 232.04, "Thorium"],
  ["Pa", 91, 231.04, "Protactinium"],
  ["U", 92, 238.03, "Uranium"],
  ["Np", 93, 237.0, "Neptunium"],
  ["Pu", 94, 244.0, "Plutonium"],
  ["Am", 95, 243.0, "Americium"],
  ["Cm", 96, 247.0, "Curium"],
  ["Bk", 97, 247.0, "Berkelium"],
  ["Cf", 98, 251.0, "Californium"],
  ["Es", 99, 252.0, "Einsteinium"],
  ["Fm", 100, 257.0, "Fermium"],
  ["Md", 101, 258.0, "Mendelevium"],
  ["No", 102, 259.0, "Nobelium"],
  ["Lr", 103, 266.0, "Lawrencium"],
  ["Rf", 104, 267.0, "Rutherfordium"],
  ["Db", 105, 268.0, "Dubnium"],
  ["Sg", 106, 269.0, "Seaborgium"],
  ["Bh", 107, 270.0, "Bohrium"],
  ["Hs", 108, 277.0, "Hassium"],
  ["Mt", 109, 278.0, "Meitnerium"],
  ["Ds", 110, 281.0, "Darmstadtium"],
  ["Rg", 111, 282.0, "Roentgenium"],
  ["Cn", 112, 285.0, "Copernicium"],
  ["Nh", 113, 286.0, "Nihonium"],
  ["Fl", 114, 289.0, "Flerovium"],
  ["Mc", 115, 290.0, "Moscovium"],
  ["Lv", 116, 293.0, "Livermorium"],
  ["Ts", 117, 294.0, "Tennessine"],
  ["Og", 118, 294.0, "Oganesson"],
];

export const ELEMENT_TABLE: Record<string, ElementInfo> = Object.fromEntries(
  RAW_ELEMENTS.map(([symbol, atomicNumber, atomicMass, name]) => [
    symbol.toUpperCase(),
    { symbol, atomicNumber, atomicMass, name },
  ]),
);

export function lookupElement(symbol: string): ElementInfo | undefined {
  const cleaned = symbol.trim().toUpperCase();
  return ELEMENT_TABLE[cleaned];
}

export function lookupElementByAtomicNumber(z: number): ElementInfo | undefined {
  const rounded = Math.round(z);
  for (const info of Object.values(ELEMENT_TABLE)) {
    if (info.atomicNumber === rounded) {
      return info;
    }
  }
  return undefined;
}

export interface KeywordDoc {
  keyword: string;
  detail: string;
  doc: string;
}

export const GAMESS_GROUPS: ReadonlyArray<KeywordDoc> = [
  {
    keyword: "$CONTRL",
    detail: "GAMESS Control Namelist",
    doc: "Specifies wavefunction type (`SCFTYP`), run type (`RUNTYP`), net molecular charge (`ICHARG`), and spin multiplicity (`MULT`).",
  },
  {
    keyword: "$SYSTEM",
    detail: "GAMESS System Namelist",
    doc: "Configures execution wall-time limit (`TIMLIM`) in minutes and dynamic workspace (`MEMORY`) in 64-bit words.",
  },
  {
    keyword: "$BASIS",
    detail: "GAMESS Basis Set Namelist",
    doc: "Selects Gaussian basis family (`GBASIS`, e.g. `STO`, `N31`, `N21`, `CCPVDZ`), contraction count (`NGAUSS`), and polarization functions (`NDFUNC`, `NPFUNC`).",
  },
  {
    keyword: "$DATA",
    detail: "GAMESS Molecular Geometry",
    doc: "Defines molecule title, Schoenflies point-group symmetry (`C1`, `CNV`, `CS`, `CI`, `DNH`), and symmetry-unique nuclear coordinates.",
  },
  {
    keyword: "$SCF",
    detail: "GAMESS SCF Convergence",
    doc: "Controls Self-Consistent Field convergence threshold (`CONV`), DIIS extrapolation (`DIIS`), and damping.",
  },
  {
    keyword: "$STATPT",
    detail: "GAMESS Stationary Point Search",
    doc: "Controls geometry optimization tolerances (`OPTTOL`), maximum steps (`NSTEP`), and Hessian evaluation.",
  },
  {
    keyword: "$GUESS",
    detail: "GAMESS Initial Orbital Guess",
    doc: "Specifies initial molecular orbital guess (`GUESS=HUCKEL`, `HCORE`, `MOREAD`).",
  },
  {
    keyword: "$END",
    detail: "GAMESS Namelist Terminator",
    doc: "Closes the currently open GAMESS `$GROUP` namelist block.",
  },
];

export const GAMESS_PARAMETERS: ReadonlyArray<KeywordDoc> = [
  {
    keyword: "SCFTYP",
    detail: "SCF Wavefunction Type",
    doc: "Wavefunction model: `RHF` (Restricted Hartree-Fock), `UHF` (Unrestricted), `ROHF`, `GVB`, `MCSCF`, or `NONE`.",
  },
  {
    keyword: "RUNTYP",
    detail: "Calculation Task",
    doc: "Job type: `ENERGY`, `GRADIENT`, `OPTIMIZE`, `SADPOINT`, `HESSIAN`, `IRC`, `MD`, or `PROP`.",
  },
  {
    keyword: "ICHARG",
    detail: "Molecular Net Charge",
    doc: "Integer total molecular charge (default `0` for neutral molecules).",
  },
  {
    keyword: "MULT",
    detail: "Spin Multiplicity",
    doc: "Electronic spin multiplicity `2S + 1` (`1` = singlet, `2` = doublet, `3` = triplet).",
  },
  {
    keyword: "TIMLIM",
    detail: "CPU Time Limit",
    doc: "Maximum job CPU time limit in minutes (default `600`).",
  },
  {
    keyword: "MEMORY",
    detail: "Replicated Memory",
    doc: "Workspace memory allocation in 8-byte words.",
  },
  {
    keyword: "GBASIS",
    detail: "Gaussian Basis Family",
    doc: "Basis set family (`STO`, `N21`, `N31`, `N311`, `DZV`, `TZV`, `CCPVDZ`, `APCSEG-1`).",
  },
  {
    keyword: "NGAUSS",
    detail: "Contraction Primitives",
    doc: "Number of Gaussian primitives per core/split-valence shell (e.g. `3` for `STO-3G`, `6` for `6-31G`).",
  },
  {
    keyword: "NDFUNC",
    detail: "Heavy-Atom d-Polarization",
    doc: "Number of d-type polarization shells added to heavy atoms (e.g. `1` for `6-31G*`).",
  },
  {
    keyword: "NPFUNC",
    detail: "Hydrogen p-Polarization",
    doc: "Number of p-type polarization shells added to hydrogen atoms (e.g. `1` for `6-31G**`).",
  },
];

export const MOPAC_HAMILTONIANS: ReadonlySet<string> = new Set(["AM1", "PM3", "MNDO", "MINDO3", "PM6", "PM7", "RM1"]);

export const MOPAC_KEYWORDS: ReadonlyArray<KeywordDoc> = [
  {
    keyword: "PM3",
    detail: "MOPAC PM3 Hamiltonian",
    doc: "Stewart's Parametric Method 3 (1989) semi-empirical NDDO molecular orbital Hamiltonian.",
  },
  {
    keyword: "AM1",
    detail: "MOPAC AM1 Hamiltonian",
    doc: "Dewar's Austin Model 1 (1985) semi-empirical NDDO Hamiltonian with Gaussian core-core terms.",
  },
  {
    keyword: "MNDO",
    detail: "MOPAC MNDO Hamiltonian",
    doc: "Modified Neglect of Diatomic Overlap (Dewar & Thiel, 1977) semi-empirical SCF method.",
  },
  {
    keyword: "MINDO3",
    detail: "MOPAC MINDO/3 Hamiltonian",
    doc: "Modified Intermediate Neglect of Differential Overlap version 3 (Bingham, Dewar, Lo, 1975).",
  },
  {
    keyword: "EF",
    detail: "Eigenvector Following Optimizer",
    doc: "Baker's Eigenvector Following geometry optimization algorithm for minima and transition states.",
  },
  {
    keyword: "PRECISE",
    detail: "Tight Convergence Criteria",
    doc: "Tightens SCF energy and gradient norm tolerances by a factor of 100.",
  },
  {
    keyword: "CHARGE",
    detail: "MOPAC Molecular Charge",
    doc: "Sets integer net molecular charge (`CHARGE=n`).",
  },
  {
    keyword: "SINGLET",
    detail: "Spin State S=0",
    doc: "Requests singlet spin state (`MULT = 1`).",
  },
  {
    keyword: "DOUBLET",
    detail: "Spin State S=1/2",
    doc: "Requests doublet spin state (`MULT = 2`).",
  },
  {
    keyword: "TRIPLET",
    detail: "Spin State S=1",
    doc: "Requests triplet spin state (`MULT = 3`).",
  },
];

export const VALID_SCFTYP: ReadonlySet<string> = new Set(["RHF", "UHF", "ROHF", "GVB", "MCSCF", "NONE"]);

export const VALID_RUNTYP: ReadonlySet<string> = new Set([
  "ENERGY",
  "GRADIENT",
  "HESSIAN",
  "OPTIMIZE",
  "TRUDGE",
  "SADPOINT",
  "MINENERGY",
  "IRC",
  "VSCF",
  "DRC",
  "MD",
  "MOROKUMA",
  "TRANSITN",
  "FFIELD",
  "TDHF",
  "PROP",
  "SURFACE",
]);

/**
 * Estimates the symmetry replication factor of a `$DATA` atom given the point group.
 * In GAMESS `CNV n` (e.g. `CNV 2` for H2O), atoms on the z-axis (`x=0, y=0`) have
 * multiplicity 1, while off-axis atoms have multiplicity `n`.
 */
export function computeSymmetryMultiplicity(
  symGroup: string | undefined,
  symOrder: number | undefined,
  x: number,
  y: number,
  z: number,
): number {
  if (!symGroup) return 1;
  const g = symGroup.toUpperCase();
  if (g === "C1") return 1;

  const eps = 1e-6;
  const onZAxis = Math.abs(x) < eps && Math.abs(y) < eps;
  const onOrigin = onZAxis && Math.abs(z) < eps;

  if (g === "CS") {
    // Mirror plane (typically xy or xz): off-plane atoms double
    return Math.abs(z) < eps ? 1 : 2;
  }
  if (g === "CI") {
    return onOrigin ? 1 : 2;
  }
  if (g === "CN" || g === "CNV" || g === "CNH") {
    const n = symOrder && symOrder > 1 ? symOrder : 2;
    if (g === "CNV" || g === "CN") {
      return onZAxis ? 1 : n;
    }
    // CNH has additional sigma_h reflection plane at z = 0
    const horizFactor = Math.abs(z) < eps ? 1 : 2;
    return (onZAxis ? 1 : n) * horizFactor;
  }
  if (g === "DN" || g === "DNH" || g === "DND") {
    const n = symOrder && symOrder > 1 ? symOrder : 2;
    if (onOrigin) return 1;
    if (onZAxis) return 2;
    return Math.abs(z) < eps ? n : 2 * n;
  }
  return 1;
}
