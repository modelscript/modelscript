// SPDX-License-Identifier: AGPL-3.0-or-later

/** Canonical manufacturing feature classifications used by CAPP feature recognition and planning. */
export type ManufacturingFeatureKind =
  "bore" | "pocket" | "thin_wall" | "overhang" | "sheet_bend" | "boss" | "solder_pad" | "planar_face";

/** Dimensional, tolerance, and surface finish specification for a single part feature. */
export interface ProductFeatureSpec {
  featureId: string;
  kind: ManufacturingFeatureKind;
  nominalMm: number;
  tolerancePlusMm: number;
  toleranceMinusMm: number;
  targetRoughnessRaUm?: number | undefined;
  qifCharacteristicId?: string | undefined;
}

/** Normalized manufacturable part specification derived from CAD/QIF or SysML/BOM inputs. */
export interface ProductPartSpec {
  partId: string;
  partNumber: string;
  name: string;
  materialHint: string;
  boundingBoxMm: [number, number, number];
  volumeMm3: number;
  massKg: number;
  annualVolume: number;
  features: readonly ProductFeatureSpec[];
  tightestToleranceMm: number;
  targetRoughnessRaUm: number;
}

/** Assembly-level joining relationship between two parts in a product assembly. */
export interface AssemblyJoinConstraint {
  joinId: string;
  parentPartId: string;
  childPartId: string;
  joinKind: "fastener" | "weld" | "press_fit" | "adhesive" | "solder";
}

/** Full product and production-rate specification for multi-part CAPP synthesis. */
export interface ProductAssemblySpec {
  assemblyId: string;
  name: string;
  targetUnitsPerYear: number;
  shiftsPerDay: number;
  operatingDaysPerYear: number;
  parts: readonly ProductPartSpec[];
  joins: readonly AssemblyJoinConstraint[];
}

/**
 * Creates the 3-part reference electro-mechanical drone assembly specification:
 * 1. Ti-6Al-4V motor bracket (`overhang` + `bore`)
 * 2. PEEK avionics housing (`thin_wall` + `boss`)
 * 3. FR4/SAC305 flight-controller PCB (`solder_pad`)
 * joined with two mechanical fastener constraints.
 */
export function createReferenceDroneAssemblySpec(): ProductAssemblySpec {
  const parts: ProductPartSpec[] = [
    {
      partId: "motor-bracket",
      partNumber: "DRN-MB-001",
      name: "Ti-6Al-4V Motor Bracket",
      materialHint: "Ti-6Al-4V",
      boundingBoxMm: [90, 70, 45],
      volumeMm3: 44500,
      massKg: 0.197,
      annualVolume: 10000,
      features: [
        {
          featureId: "mb-overhang-1",
          kind: "overhang",
          nominalMm: 45,
          tolerancePlusMm: 0.1,
          toleranceMinusMm: 0.1,
          targetRoughnessRaUm: 6.3,
          qifCharacteristicId: "QIF-MB-001",
        },
        {
          featureId: "mb-bore-1",
          kind: "bore",
          nominalMm: 22.0,
          tolerancePlusMm: 0.02,
          toleranceMinusMm: 0.02,
          targetRoughnessRaUm: 0.8,
          qifCharacteristicId: "QIF-MB-002",
        },
      ],
      tightestToleranceMm: 0.02,
      targetRoughnessRaUm: 0.8,
    },
    {
      partId: "avionics-housing",
      partNumber: "DRN-AH-002",
      name: "PEEK Avionics Housing",
      materialHint: "PEEK 450G",
      boundingBoxMm: [120, 85, 35],
      volumeMm3: 32000,
      massKg: 0.0416,
      annualVolume: 10000,
      features: [
        {
          featureId: "ah-thinwall-1",
          kind: "thin_wall",
          nominalMm: 2.0,
          tolerancePlusMm: 0.05,
          toleranceMinusMm: 0.05,
          targetRoughnessRaUm: 0.8,
          qifCharacteristicId: "QIF-AH-001",
        },
        {
          featureId: "ah-boss-1",
          kind: "boss",
          nominalMm: 6.0,
          tolerancePlusMm: 0.05,
          toleranceMinusMm: 0.05,
          targetRoughnessRaUm: 1.6,
          qifCharacteristicId: "QIF-AH-002",
        },
      ],
      tightestToleranceMm: 0.05,
      targetRoughnessRaUm: 0.8,
    },
    {
      partId: "flight-controller-pcb",
      partNumber: "DRN-FC-003",
      name: "Flight Controller PCB",
      materialHint: "FR4 / SAC305",
      boundingBoxMm: [80, 60, 1.6],
      volumeMm3: 7680,
      massKg: 0.014,
      annualVolume: 10000,
      features: [
        {
          featureId: "fc-pad-1",
          kind: "solder_pad",
          nominalMm: 0.5,
          tolerancePlusMm: 0.05,
          toleranceMinusMm: 0.05,
          targetRoughnessRaUm: 1.6,
          qifCharacteristicId: "QIF-FC-001",
        },
        {
          featureId: "fc-pad-2",
          kind: "solder_pad",
          nominalMm: 1.27,
          tolerancePlusMm: 0.05,
          toleranceMinusMm: 0.05,
          targetRoughnessRaUm: 1.6,
          qifCharacteristicId: "QIF-FC-002",
        },
      ],
      tightestToleranceMm: 0.05,
      targetRoughnessRaUm: 1.6,
    },
  ];

  const joins: AssemblyJoinConstraint[] = [
    {
      joinId: "join-housing-bracket",
      parentPartId: "avionics-housing",
      childPartId: "motor-bracket",
      joinKind: "fastener",
    },
    {
      joinId: "join-housing-pcb",
      parentPartId: "avionics-housing",
      childPartId: "flight-controller-pcb",
      joinKind: "fastener",
    },
  ];

  return {
    assemblyId: "drone-avionics-motor-pod",
    name: "Quadrotor Motor Pod & Avionics Assembly",
    targetUnitsPerYear: 10000,
    shiftsPerDay: 2,
    operatingDaysPerYear: 250,
    parts,
    joins,
  };
}
