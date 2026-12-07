// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildAnatomyAnimationBindings,
  evaluateAnatomyAnimationFrame,
  simulatePulsatileCardioRespiratory,
} from "@modelscript/cad-viewer/anatomy-animator";
import {
  ANATOMY_SUBSYSTEMS,
  createBodyParts3dManifest,
  inferAnatomySubsystemsFromParts,
  mapPhysiologyTelemetryToColor,
  resolveAnatomyMeshUrl,
  transformAnatomicalPoint,
} from "@modelscript/cad-viewer/anatomy-atlas";
import { createDefaultAssemblyVisibility, resolvePartPresentation } from "@modelscript/cad-viewer/assembly-visibility";
import {
  evaluateSurgicalTrajectoryClearance,
  evaluateVascularResectionRisk,
  simulateClosedLoopClinicalIntervention,
} from "@modelscript/cad-viewer/clinical-twin";
import {
  buildCoupledWalkingPhysiologyOptions,
  buildGaitAnimationBindings,
  convertOsimPoseToThree,
} from "@modelscript/cad-viewer/gait-animator";
import { parseCellml, solveCellml } from "@modelscript/cellml";
import { computeAllVoxelizedDvhs, parseDicomRt, serializeDicomRtBinary } from "@modelscript/dicom-rt";
import { createOmexBundle, parseOmexManifestXml, validateOmexBundle } from "@modelscript/exchange";
import { parseFebio, solveFebioNonlinearFem } from "@modelscript/febio";
import { extractSmoothIsoSurfaceMesh, parseNifti, serializeNifti2Binary } from "@modelscript/nifti";
import {
  BFO,
  findAnatomyByFmaId,
  FMA,
  getAnatomyOntologyPack,
  getBfoIofCoreAxioms,
  HUMAN_ANATOMY_CATALOG,
  TableauReasoner,
} from "@modelscript/ontology";
import {
  computeOpenSimForwardDynamics,
  evaluateOpenSimPoseForViewer,
  generateNormativeGaitMot,
  parseOpenSim,
  simulateMuscleDynamics,
  solveOpenSimStaticOptimization,
} from "@modelscript/opensim";

const __dirname = dirname(fileURLToPath(import.meta.url));

function readTwinArtifact(filename: string): string {
  return readFileSync(join(__dirname, filename), "utf8");
}

describe("Whole-Body Human Anatomy & Physiology Digital Twin", () => {
  const modelicaSource = readTwinArtifact("whole_body_physiology.mo");
  const osimXml = readTwinArtifact("full_body_musculoskeletal.osim");
  const febXml = readTwinArtifact("heart_myocardium.feb");
  const cellmlXml = readTwinArtifact("cardiac_myocyte.cellml");
  const manifestXml = readTwinArtifact("manifest.xml");

  it("validates FMA/Uberon OWL 2 ontology consistency and SHACL conformance across all twin organs and muscles", () => {
    const pack = getAnatomyOntologyPack();
    const reasoner = new TableauReasoner();

    reasoner.loadOntology([
      ...getBfoIofCoreAxioms(),
      ...pack.axioms,

      // Organ systems
      { type: "IndividualDeclaration", iri: "twin:CardiovascularSystem", sourceLang: "modelica" },
      {
        type: "ClassAssertion",
        classIri: FMA.CardiovascularSystem,
        individualIri: "twin:CardiovascularSystem",
        sourceLang: "modelica",
      },
      { type: "IndividualDeclaration", iri: "twin:RespiratorySystem", sourceLang: "modelica" },
      {
        type: "ClassAssertion",
        classIri: FMA.RespiratorySystem,
        individualIri: "twin:RespiratorySystem",
        sourceLang: "modelica",
      },

      // Organs (Heart FMA:7088, Lung FMA:7195)
      { type: "IndividualDeclaration", iri: "twin:Heart", sourceLang: "febio" },
      { type: "ClassAssertion", classIri: FMA.Organ, individualIri: "twin:Heart", sourceLang: "febio" },
      {
        type: "DataPropertyAssertion",
        propertyIri: FMA.fma_id,
        subjectIri: "twin:Heart",
        value: "FMA:7088",
        sourceLang: "febio",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: FMA.part_of,
        subjectIri: "twin:Heart",
        objectIri: "twin:CardiovascularSystem",
        sourceLang: "febio",
      },

      { type: "IndividualDeclaration", iri: "twin:Lung", sourceLang: "modelica" },
      { type: "ClassAssertion", classIri: FMA.Organ, individualIri: "twin:Lung", sourceLang: "modelica" },
      {
        type: "DataPropertyAssertion",
        propertyIri: FMA.fma_id,
        subjectIri: "twin:Lung",
        value: "FMA:7195",
        sourceLang: "modelica",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: FMA.part_of,
        subjectIri: "twin:Lung",
        objectIri: "twin:RespiratorySystem",
        sourceLang: "modelica",
      },

      // Bones (Pelvis FMA:9578, Femur FMA:24474, Tibia FMA:24476)
      { type: "IndividualDeclaration", iri: "twin:Pelvis", sourceLang: "opensim" },
      { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "twin:Pelvis", sourceLang: "opensim" },
      { type: "IndividualDeclaration", iri: "twin:Femur", sourceLang: "opensim" },
      { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "twin:Femur", sourceLang: "opensim" },
      { type: "IndividualDeclaration", iri: "twin:Tibia", sourceLang: "opensim" },
      { type: "ClassAssertion", classIri: FMA.Bone, individualIri: "twin:Tibia", sourceLang: "opensim" },

      // SkeletalMuscle (Quadriceps FMA:22428) attaching to Pelvis & Tibia
      { type: "IndividualDeclaration", iri: "twin:Quadriceps", sourceLang: "opensim" },
      { type: "ClassAssertion", classIri: FMA.SkeletalMuscle, individualIri: "twin:Quadriceps", sourceLang: "opensim" },
      {
        type: "DataPropertyAssertion",
        propertyIri: FMA.fma_id,
        subjectIri: "twin:Quadriceps",
        value: "FMA:22428",
        sourceLang: "opensim",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: FMA.attaches_to,
        subjectIri: "twin:Quadriceps",
        objectIri: "twin:Pelvis",
        sourceLang: "opensim",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: FMA.attaches_to,
        subjectIri: "twin:Quadriceps",
        objectIri: "twin:Tibia",
        sourceLang: "opensim",
      },

      // PhysiologicalProcess (CardiacCycle)
      { type: "IndividualDeclaration", iri: "twin:CardiacCycle", sourceLang: "cellml" },
      {
        type: "ClassAssertion",
        classIri: FMA.PhysiologicalProcess,
        individualIri: "twin:CardiacCycle",
        sourceLang: "cellml",
      },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: FMA.participates_in,
        subjectIri: "twin:CardiacCycle",
        objectIri: "twin:Heart",
        sourceLang: "cellml",
      },
    ]);

    reasoner.classify();
    assert.equal(reasoner.checkConsistency().isConsistent, true);
    assert.equal(reasoner.isSubClassOf(FMA.Organ, BFO.MaterialEntity).holds, true);
    assert.equal(reasoner.isSubClassOf(FMA.PhysiologicalProcess, BFO.Process).holds, true);

    const violations = reasoner.validateShacl(pack.shaclShapes);
    assert.equal(violations.length, 0, `Expected 0 SHACL violations, got: ${JSON.stringify(violations)}`);
  });

  it("parses OpenSim, FEBio, and CellML models and validates the COMBINE OMEX bundle", () => {
    // 1. OpenSim musculoskeletal model + coupled Featherstone-style dynamics + Static Optimization
    const osim = parseOpenSim(osimXml, "file:///full_body_musculoskeletal.osim");
    assert.equal(osim.modelName, "human_full_body_core");
    assert.equal(osim.bodies.length, 4);
    assert.ok(osim.bodies.some((b) => b.name === "pelvis"));
    assert.ok(osim.bodies.some((b) => b.name === "femur_r"));
    assert.ok(osim.bodies.some((b) => b.name === "tibia_r"));
    assert.equal(osim.muscles.length, 2);
    assert.ok(osim.muscles.some((m) => m.name === "rect_fem_r"));

    const fd = computeOpenSimForwardDynamics(osim, [0, 0.2, -0.3], [0, 0, 0], [0, 5, 10]);
    assert.equal(fd.qdd.length, 3);
    assert.ok(fd.qdd.every((v) => Number.isFinite(v)));

    const osimSim = simulateMuscleDynamics(osim, {
      duration: 0.05,
      dt: 0.01,
      dynamicsMode: "coupled",
      excitations: { rect_fem_r: 0.7 },
    });
    assert.equal(osimSim.steps, 5);

    const staticOpt = solveOpenSimStaticOptimization(
      osim,
      { lumbar_extension: 0, hip_flexion_r: 0.2, knee_angle_r: -0.3 },
      { lumbar_extension: 0, hip_flexion_r: 5.0, knee_angle_r: 12.0 },
    );
    assert.ok(staticOpt.activations["rect_fem_r"]! >= 0.01);

    // 2. FEBio myocardium solid model + Nonlinear Total-Lagrangian tet4 FEM
    const feb = parseFebio(febXml);
    assert.equal(feb.format, "feb");
    assert.equal(feb.materials.length, 1);
    assert.equal(feb.materials[0]?.name, "Heart_Myocardium_FMA7088");
    assert.equal(feb.loads.length, 1);
    assert.equal(feb.boundaryConditions.length, 1);
    const femRes = solveFebioNonlinearFem(feb, { loadSteps: 4, maxNewtonIter: 25, residualTol: 1e-7 });
    assert.equal(femRes.converged, true);
    assert.ok(femRes.maxVonMisesStress > 0);
    const myocardiumStressColor = mapPhysiologyTelemetryToColor("tissue_stress_kpa", femRes.maxVonMisesStress);
    assert.match(myocardiumStressColor.hex, /^#[0-9a-f]{6}$/);

    // 3. CellML cardiac myocyte electrophysiology model + TR-BDF2 stiff simulation
    const cellml = parseCellml(cellmlXml, "file:///cardiac_myocyte.cellml");
    assert.equal(cellml.name, "cardiac_ventricular_myocyte");
    const membrane = cellml.components.get("cardiac_membrane");
    assert.ok(membrane, "Expected 'cardiac_membrane' component in CellML model");
    assert.ok(membrane.variables.has("V_m"), "Expected 'V_m' variable in cardiac_membrane");
    const cellmlSim = solveCellml(cellml, { duration: 10.0, dt: 0.2, method: "trbdf2" });
    assert.ok(
      cellmlSim.finalValues["cardiac_membrane.V_m"]! > -85.0,
      `Expected depolarized V_m > -85 mV after stimulus, got ${cellmlSim.finalValues["cardiac_membrane.V_m"]}`,
    );

    // 4. Modelica physiological model check
    assert.ok(modelicaSource.includes("model WholeBodyPhysiology"));
    assert.ok(modelicaSource.includes("FMA:7088"));

    // 5. COMBINE OMEX manifest & bundle validation
    const manifestEntries = parseOmexManifestXml(manifestXml);
    const contentByLocation: Record<string, string> = {
      "./whole_body_physiology.mo": modelicaSource,
      "./full_body_musculoskeletal.osim": osimXml,
      "./heart_myocardium.feb": febXml,
      "./cardiac_myocyte.cellml": cellmlXml,
    };

    const bundle = createOmexBundle(
      manifestEntries.map((entry) => ({
        ...entry,
        content: contentByLocation[entry.location],
      })),
    );
    const validation = validateOmexBundle(bundle);
    assert.equal(validation.valid, true, `Expected valid OMEX bundle: ${JSON.stringify(validation.issues)}`);
  });

  it("bridges 3D anatomical coordinates, organ-system layers, ghost-shell skin, and telemetry shading", () => {
    const osim = parseOpenSim(osimXml, "file:///full_body_musculoskeletal.osim");
    const feb = parseFebio(febXml);

    // Verify coordinate transformation between RAS (catalog), LPS (DICOM-RT/BP3D), ISB/OpenSim, and Three.js
    const heart = findAnatomyByFmaId("FMA:7088");
    assert.ok(heart);
    const heartInOsim = transformAnatomicalPoint(heart.centerRasM, "ras", "isb_opensim");
    const heartInLpsMm = transformAnatomicalPoint(heart.centerRasM, "ras", "lps", { fromUnit: "m", toUnit: "mm" });
    const heartInThree = transformAnatomicalPoint(heartInLpsMm, "lps", "threejs", { fromUnit: "mm", toUnit: "m" });
    const expectedThree = transformAnatomicalPoint(heart.centerRasM, "ras", "threejs");
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(heartInThree[i]! - expectedThree[i]!) < 1e-9);
    }
    assert.ok(heartInOsim[1] > 0.3, "Heart should be superior to pelvis origin in OpenSim +Y");

    // Classify parts from OpenSim, FEBio, and full-body catalog into 11 organ-system layers
    const combinedParts = [
      ...osim.bodies.map((b) => ({ name: b.name })),
      ...osim.muscles.map((m) => ({ name: m.name })),
      ...feb.materials.map((m) => ({ name: m.name })),
      ...HUMAN_ANATOMY_CATALOG.map((e) => ({ name: e.name, fmaId: e.fmaId })),
    ];
    const summaries = inferAnatomySubsystemsFromParts(combinedParts);
    assert.equal(summaries.length, ANATOMY_SUBSYSTEMS.length);

    // Ghost-shell mode should turn integumentary skin translucent while keeping heart opaque
    const ghostVis = createDefaultAssemblyVisibility({ ghostShellEnabled: true });
    const skinDef = ANATOMY_SUBSYSTEMS.find((s) => s.id === "integumentary");
    const skinPres = resolvePartPresentation("integumentary", ghostVis, {
      isDefaultGhostable: skinDef?.defaultGhostable,
    });
    const cardioPres = resolvePartPresentation("cardiovascular", ghostVis, { isDefaultGhostable: false });
    assert.equal(skinPres.ghosted, true);
    assert.ok(skinPres.opacity < 0.3);
    assert.equal(cardioPres.ghosted, false);
    assert.equal(cardioPres.opacity, 1);

    // External on-demand BodyParts3D mesh manifest resolution
    const manifest = createBodyParts3dManifest();
    assert.ok(resolveAnatomyMeshUrl(manifest, "FMA:7088")?.endsWith("FMA7088.glb"));
    assert.ok(resolveAnatomyMeshUrl(manifest, "FMA:24474")?.endsWith("FMA24474.glb"));
  });

  it("simulates coupled whole-body physiology ODEs within healthy physiological bounds and maps 3D colors", () => {
    // Parameters matching whole_body_physiology.mo
    const HR = 72.0;
    const SV = 0.072;
    const CO = HR * SV; // 5.184 L/min
    const R_sys = 17.5;
    const C_art = 0.015;
    const P_ven = 5.0;
    const V_alv = 2.5;
    const PiO2 = 149.0;
    const VA = 5.2;
    const VO2 = 0.25;
    const tau_resp = 0.25;
    const C_core = 240.0;
    const M_basal = 0.085;
    const G_skin = 0.012;
    const T_skin = 33.0;

    // Initial conditions
    let P_art = 95.0;
    let PaO2 = 98.0;
    let T_core = 37.0;

    // 10-minute RK4/Euler integration with dt = 0.01 min
    const dt = 0.01;
    const steps = 1000;
    for (let k = 0; k < steps; k++) {
      const dPart = (CO - (P_art - P_ven) / R_sys) / C_art;
      const dPaO2 = (VA * (PiO2 - PaO2) - 863.0 * VO2) / (60.0 * V_alv * tau_resp);
      const dTcore = (60.0 / C_core) * (M_basal - G_skin * (T_core - T_skin));

      P_art += dt * dPart;
      PaO2 += dt * dPaO2;
      T_core += dt * dTcore;
    }

    const SpO2 = (100.0 * PaO2 ** 2.7) / (PaO2 ** 2.7 + 26.8 ** 2.7);

    // Steady-state checks: P_art ~ 95.72 mmHg, PaO2 ~ 107.5 mmHg, SpO2 ~ 97.7%, T_core ~ 37.1-37.4 degC
    assert.ok(P_art >= 80 && P_art <= 120, `Expected P_art in [80, 120] mmHg, got ${P_art}`);
    assert.ok(SpO2 >= 95 && SpO2 <= 100, `Expected SpO2 in [95, 100] %, got ${SpO2}`);
    assert.ok(T_core >= 36.5 && T_core <= 37.5, `Expected T_core in [36.5, 37.5] C, got ${T_core}`);

    const bpColor = mapPhysiologyTelemetryToColor("blood_pressure_mmhg", P_art);
    const spo2Color = mapPhysiologyTelemetryToColor("spo2_pct", SpO2);
    const tempColor = mapPhysiologyTelemetryToColor("temperature_c", T_core);
    const muscleColor = mapPhysiologyTelemetryToColor("muscle_activation", 0.45);

    for (const c of [bpColor, spo2Color, tempColor, muscleColor]) {
      assert.match(c.hex, /^#[0-9a-f]{6}$/);
      assert.ok(c.normalized >= 0 && c.normalized <= 1);
    }
  });

  it("extracts smooth .nii.gz NIfTI-2 heart mesh and computes binary DICOM Part 10 voxelized organ DVHs", () => {
    // 1. NIfTI-2 gzipped segmented heart volume (FMA:7088) -> smooth RAS isosurface -> Three.js frame
    const nx = 11;
    const ny = 11;
    const nz = 11;
    const voxels: number[] = [];
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          voxels.push(Math.hypot(i - 5, j - 5, k - 5) <= 3.5 ? 1 : 0);
        }
      }
    }
    const dummyRange = {
      startOffset: 0,
      endOffset: 1,
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 1,
    };
    const heartVolBytes = serializeNifti2Binary(
      {
        format: "nifti2",
        title: "HeartSegFMA7088",
        header: {
          sizeofHdr: 540,
          magic: "n+2",
          datatypeCode: 16,
          datatypeName: "FLOAT32",
          bitpix: 32,
          dim: [3, nx, ny, nz, 1, 1, 1, 1],
          pixdim: [1, 4, 4, 4, 1, 1, 1, 1],
          voxOffset: 544,
          sclSlope: 1,
          sclInter: 0,
          qformCode: 1,
          sformCode: 1,
          quaternB: 0,
          quaternC: 0,
          quaternD: 0,
          qoffsetX: -50,
          qoffsetY: 20,
          qoffsetZ: 380,
          srowX: [4, 0, 0, -50],
          srowY: [0, 4, 0, 20],
          srowZ: [0, 0, 4, 380],
          description: "HeartSegFMA7088",
          intentCode: 1002,
          isSegmentation: true,
        },
        voxels,
        hasExplicitVoxelPayload: true,
        labels: [{ id: 1, name: "Heart", range: dummyRange }],
        rois: [],
        range: dummyRange,
      },
      { gzip: true },
    );

    const parsedNifti = parseNifti(heartVolBytes, "file:///heart_fma7088.nii.gz");
    assert.equal(parsedNifti.format, "nifti2");
    const heartMesh = extractSmoothIsoSurfaceMesh(parsedNifti, { isoValue: 0.5, smoothingIterations: 3 });
    assert.ok(heartMesh.verticesRAS.length > 0 && heartMesh.triangles.length > 0);
    const firstVertexThree = transformAnatomicalPoint(heartMesh.verticesRAS[0]!, "ras", "threejs", {
      fromUnit: "mm",
      toUnit: "m",
    });
    assert.ok(firstVertexThree[1] > 0.3, "Heart mesh vertex should sit at thoracic +Y in Three.js meters");

    // 2. Binary DICOM Part 10 RTSTRUCT + RTDOSE for Heart (FMA:7088) and Lung_L (FMA:7195)
    const rows = 12;
    const cols = 12;
    const frames = 3;
    const doseValues = new Float32Array(rows * cols * frames);
    for (let f = 0; f < frames; f++) {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = c * 5;
          const y = r * 5;
          doseValues[f * rows * cols + r * cols + c] = x < 30 ? 45.0 : 12.0 + 0 * y;
        }
      }
    }

    const dcmBytes = serializeDicomRtBinary({
      planId: "TWIN-RT-01",
      planLabel: "ThoracicTwin",
      patientId: "HUMAN-TWIN-001",
      frameOfReferenceUid: "1.2.826.0.1.3680043.9.9999.2",
      prescribedDoseGy: 45,
      fractions: 15,
      structures: [
        {
          roiNumber: 1,
          name: "Lung_L",
          interpretedType: "PTV",
          volumeCc: 10,
          contours: [0, 5, 10].map((z) => ({
            z,
            geometricType: "CLOSED_PLANAR" as const,
            points: [
              [5, 5, z],
              [25, 5, z],
              [25, 25, z],
              [5, 25, z],
            ],
          })),
          range: dummyRange,
        },
        {
          roiNumber: 2,
          name: "Heart",
          interpretedType: "ORGAN",
          volumeCc: 10,
          contours: [0, 5, 10].map((z) => ({
            z,
            geometricType: "CLOSED_PLANAR" as const,
            points: [
              [35, 5, z],
              [55, 5, z],
              [55, 25, z],
              [35, 25, z],
            ],
          })),
          range: dummyRange,
        },
      ],
      beams: [],
      dvhs: [],
      doseGrid: {
        rows,
        columns: cols,
        numberOfFrames: frames,
        pixelSpacingMm: [5, 5],
        imagePositionPatientMm: [0, 0, 0],
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        gridFrameOffsetVectorMm: [0, 5, 10],
        doseGridScalingGy: 0.001,
        valuesGy: doseValues,
      },
      range: dummyRange,
    });

    const parsedDcm = parseDicomRt(dcmBytes, "file:///twin_rt.dcm");
    assert.equal(parsedDcm.structures.find((s) => s.name === "Heart")?.fmaId, "FMA:7088");
    assert.equal(parsedDcm.structures.find((s) => s.name === "Lung_L")?.fmaId, "FMA:7195");

    const dvhs = computeAllVoxelizedDvhs(parsedDcm, { numBins: 45 });
    const lungDvh = dvhs.find((d) => d.roiName === "Lung_L")!;
    const heartDvh = dvhs.find((d) => d.roiName === "Heart")!;
    assert.ok(Math.abs(lungDvh.meanDoseGy - 45) < 0.1);
    assert.ok(Math.abs(heartDvh.meanDoseGy - 12) < 0.1);

    const heartDoseColor = mapPhysiologyTelemetryToColor("absorbed_dose_gy", heartDvh.meanDoseGy);
    assert.match(heartDoseColor.hex, /^#[0-9a-f]{6}$/);
  });

  it("drives 3D heart pumping, aortic distension, breathing, and blood particles from pulsatile Modelica dynamics", () => {
    const pulsatileMo = readTwinArtifact("pulsatile_cardio_respiratory.mo");
    assert.ok(pulsatileMo.includes("model PulsatileCardioRespiratory"));
    assert.ok(
      pulsatileMo.includes("FMA:7088") && pulsatileMo.includes("FMA:3734") && pulsatileMo.includes("FMA:13295"),
    );

    const samples = simulatePulsatileCardioRespiratory({ durationSec: 3.0, dtSec: 0.002, heartRateBpm: 72 });
    const frame = evaluateAnatomyAnimationFrame(samples, 2.5, { particleCount: 16 });
    assert.ok(frame.organs["FMA:7088"]);
    assert.ok(frame.organs["FMA:3734"]);
    assert.ok(frame.organs["FMA:7195"]);
    assert.ok(frame.organs["FMA:13295"]);
    assert.equal(frame.particles.length, 16);
    assert.equal(buildAnatomyAnimationBindings(samples).length, 4);
  });

  it("animates full-body walking gait and couples walking speed to heart pumping & breathing", () => {
    const walkXml = readTwinArtifact("full_body_walking.osim");
    const walkDoc = parseOpenSim(walkXml, "file:///full_body_walking.osim");
    assert.equal(walkDoc.bodies.length, 12);

    const speedMps = 1.4;
    const mot = generateNormativeGaitMot({ speedMps, durationSec: 1.0, dtSec: 0.05 });
    const qMid: Record<string, number> = {};
    for (const h of mot.columnHeaders) qMid[h] = mot.columns[h]![10]!;

    const osimPose = evaluateOpenSimPoseForViewer(walkDoc, qMid, { rect_fem_r: 0.6, gastroc_l: 0.7 });
    const threeGait = convertOsimPoseToThree(
      osimPose.bodies.map((b) => ({
        bodyName: b.bodyName,
        positionOsimM: b.positionOsimM,
        rotationOsim3x3: b.rotationOsim3x3,
      })),
      osimPose.muscles,
    );

    assert.equal(Object.keys(threeGait.bones).length, 12);
    assert.ok(threeGait.bones["pelvis"]!.positionThreeM[2] > 0.6, "Pelvis advances forward along Three.js +Z");
    assert.equal(buildGaitAnimationBindings(walkDoc.bodies.map((b) => b.name)).length, 12);

    // Walking at 1.4 m/s drives faster heart rate and greater cumulative blood flow than rest
    const restFlow = simulatePulsatileCardioRespiratory(
      buildCoupledWalkingPhysiologyOptions(0.0, { durationSec: 2.5 }),
    ).at(-1)!.cumulativeFlowMl;
    const walkFlow = simulatePulsatileCardioRespiratory(
      buildCoupledWalkingPhysiologyOptions(speedMps, { durationSec: 2.5 }),
    ).at(-1)!.cumulativeFlowMl;
    assert.ok(walkFlow > restFlow * 1.25);
  });

  it("co-simulates clinical pathologies, closed-loop medical devices, and surgical planning risk", () => {
    const shock = simulateClosedLoopClinicalIntervention("septic_shock", "none");
    assert.equal(shock.overallSafe, false);

    const rescuedShock = simulateClosedLoopClinicalIntervention("septic_shock", "vasopressor");
    assert.ok(rescuedShock.metrics.mapMmhg >= 65);

    const hf = simulateClosedLoopClinicalIntervention("systolic_heart_failure", "none");
    assert.ok(hf.metrics.ejectionFractionPct < 40);

    const lvad = simulateClosedLoopClinicalIntervention("systolic_heart_failure", "lvad");
    assert.equal(lvad.overallSafe, true);
    assert.ok(lvad.metrics.cardiacOutputLPerMin >= 4.0);

    const clearance = evaluateSurgicalTrajectoryClearance([-0.08, 0.04, 0.36], [0.06, -0.03, 0.36]);
    assert.equal(clearance.overallStatus, "danger");

    const vascularRisk = evaluateVascularResectionRisk(["FMA:3734"]);
    assert.equal(vascularRisk.riskLevel, "critical");
    assert.ok(vascularRisk.affectedOrgans.some((o) => o.fmaId === "FMA:7088"));
  });
});
