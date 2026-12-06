// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import { COMBINE_FORMATS, createOmexBundle, packOmexArchive } from "@modelscript/exchange";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildGxpBioPharmaDossier,
  generateSigningKeyPair,
  verifyGxpBioPharmaDossier,
  type GxpBioPharmaDossier,
  type GxpBioPharmaDossierInput,
} from "../src/index.js";

function createValidOmexBytes(): Uint8Array {
  const sbmlXml = `<?xml version="1.0" encoding="UTF-8"?>
<sbml xmlns="http://www.sbml.org/sbml/level3/version2/core" level="3" version="2">
  <model id="mab_fedbatch" name="mAb Fed-Batch Bioreactor"/>
</sbml>`;
  const sedMlXml = `<?xml version="1.0" encoding="UTF-8"?>
<sedML xmlns="http://sed-ml.org/sed-ml/level1/version4" level="1" version="4"/>`;

  const bundle = createOmexBundle([
    {
      location: "./model/mab_fedbatch.xml",
      format: COMBINE_FORMATS.SBML,
      master: true,
      content: sbmlXml,
    },
    {
      location: "./simulation/fedbatch_run.sedml",
      format: COMBINE_FORMATS.SED_ML,
      master: false,
      content: sedMlXml,
    },
  ]);

  return packOmexArchive(bundle);
}

const VALID_PETAB_FILES = {
  yaml: [
    "format_version: 1",
    "parameter_file: parameters.tsv",
    "sbml_files:",
    "  - model/mab_fedbatch.xml",
    "condition_files:",
    "  - conditions.tsv",
    "observable_files:",
    "  - observables.tsv",
    "measurement_files:",
    "  - measurements.tsv",
  ].join("\n"),
  parametersTsv: [
    "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate",
    "mu_max\tlin\t0.01\t0.5\t0.045\t1",
    "k_d\tlog10\t0.0001\t0.1\t0.002\t1",
  ].join("\n"),
  conditionsTsv: ["conditionId\tglucose_feed", "cond_baseline\t4.5"].join("\n"),
  observablesTsv: [
    "observableId\tobservableFormula\tnoiseFormula\tobservableTransformation\tnoiseDistribution",
    "obs_vcd\tX_viable\t0.05\tlin\tnormal",
  ].join("\n"),
  measurementsTsv: [
    "observableId\tsimulationConditionId\ttime\tmeasurement",
    "obs_vcd\tcond_baseline\t0\t0.5",
    "obs_vcd\tcond_baseline\t24\t2.4",
  ].join("\n"),
};

const VALID_BATCHML_XML = `<?xml version="1.0" encoding="UTF-8"?>
<MasterRecipe ID="MR-MAB-2000L" Version="2.1.0">
  <EquipmentRequirement ID="ER-BRX" EquipmentClassID="SingleUseBioreactor2000L"/>
  <UnitProcedure ID="UP-SEED-EXP" EquipmentClassID="SingleUseBioreactor2000L" isStart="true">
    <Operation ID="OP-INOC" isStart="true">
      <Phase ID="PH-EQUIL" isStart="true"/>
      <Phase ID="PH-INOCULATE" isEnd="true"/>
      <Transition ID="TR-PH-1" FromID="PH-EQUIL" ToID="PH-INOCULATE"/>
    </Operation>
  </UnitProcedure>
</MasterRecipe>`;

describe("GxP / FDA 21 CFR Part 11 Bio/Pharma Dossier (@modelscript/ee)", () => {
  it("builds and verifies a full reproducible dossier with COMBINE .omex, PEtab, ISA-88 BatchML, provenance, and 21 CFR Part 11 Ed25519 signature", () => {
    const kp = generateSigningKeyPair("ed25519");
    const omexBytes = createValidOmexBytes();

    const input: GxpBioPharmaDossierInput = {
      dossierId: "GXP-MAB-2026-001",
      studyOrBatchId: "LOT-2026-MAB-42",
      organization: "BioSim Therapeutics Inc.",
      omex: omexBytes,
      petab: VALID_PETAB_FILES,
      batchMlXml: VALID_BATCHML_XML,
      simulationProvenance: {
        modelId: "mab_fedbatch",
        solver: "CVODE",
        solverVersion: "7.0.0",
        compilerVersion: "modelscript-0.1.0",
        startTime: 0,
        stopTime: 240,
        tolerance: 1e-8,
        seed: 42,
        parameters: { mu_max: 0.045, tempC: 37.0 },
        environment: { os: "linux", arch: "x64" },
        executedAtUtc: "2026-12-06T00:00:00.000Z",
        trajectoryArtifacts: [
          {
            name: "outputs/vcd_trajectory.csv",
            content: "time,X_viable\n0,0.5\n24,2.4\n",
          },
        ],
      },
      part11Signature: {
        signer: "Dr. Elena Rostova",
        signerId: "erostova@biosim.example",
        role: "Lead Bioprocess Engineer",
        meaning: "approval",
        signedAtUtc: "2026-12-06T01:00:00.000Z",
        organization: "BioSim Therapeutics Inc.",
      },
    };

    const dossier = buildGxpBioPharmaDossier(input, kp.privateKeyPem);

    assert.equal(dossier.dossierId, "GXP-MAB-2026-001");
    assert.equal(dossier.signatureAlgorithm, "ed25519");
    assert.equal(dossier.part11Signature.regulation, "21 CFR Part 11");
    assert.equal(dossier.part11Signature.signer, "Dr. Elena Rostova");
    assert.equal(dossier.part11Signature.role, "Lead Bioprocess Engineer");
    assert.equal(dossier.part11Signature.meaning, "approval");
    assert.equal(dossier.part11Signature.signedAtUtc, "2026-12-06T01:00:00.000Z");
    assert.equal(dossier.omex.files.length, 2);
    assert.equal(dossier.petab?.summary.parameterCount, 2);
    assert.equal(dossier.petab?.summary.measurementCount, 2);
    assert.equal(dossier.batchMl?.recipeId, "MR-MAB-2000L");
    assert.equal(dossier.simulationProvenance.trajectoryArtifacts.length, 1);

    const verification = verifyGxpBioPharmaDossier(dossier, kp.publicKeyPem);
    assert.equal(verification.valid, true, `Expected valid dossier, got errors: ${verification.errors.join("; ")}`);
    assert.equal(verification.signatureValid, true);
    assert.equal(verification.digestValid, true);
    assert.equal(verification.artifactsValid, true);
    assert.equal(verification.part11Valid, true);
    assert.deepEqual(verification.mismatchedArtifacts, []);
    assert.deepEqual(verification.missingPart11Fields, []);
    assert.deepEqual(verification.errors, []);
  });

  it("builds and verifies a minimal dossier with an in-memory OmexBundle without optional PEtab or BatchML", () => {
    const kp = generateSigningKeyPair("ed25519");
    const omexBundle = createOmexBundle([
      {
        location: "./model.xml",
        format: COMBINE_FORMATS.SBML,
        master: true,
        content: "<sbml><model id='minimal'/></sbml>",
      },
    ]);

    const dossier = buildGxpBioPharmaDossier(
      {
        studyOrBatchId: "STUDY-MIN-01",
        organization: "BioSim Therapeutics Inc.",
        omex: omexBundle,
        simulationProvenance: {
          modelId: "minimal",
          solver: "DOPRI5",
        },
        part11Signature: {
          signer: "Dr. Alan Turing",
          role: "QA Reviewer",
          meaning: "review",
        },
      },
      kp.privateKeyPem,
    );

    assert.equal(dossier.petab, undefined);
    assert.equal(dossier.batchMl, undefined);
    const verification = verifyGxpBioPharmaDossier(dossier, kp.publicKeyPem);
    assert.equal(verification.valid, true);
  });

  it("detects tampered embedded artifact content in OMEX, PEtab, BatchML, and simulation provenance", () => {
    const kp = generateSigningKeyPair("ed25519");
    const dossier = buildGxpBioPharmaDossier(
      {
        studyOrBatchId: "LOT-TAMPER-TEST",
        organization: "BioSim Therapeutics Inc.",
        omex: createValidOmexBytes(),
        petab: VALID_PETAB_FILES,
        batchMlXml: VALID_BATCHML_XML,
        simulationProvenance: {
          modelId: "mab_fedbatch",
          solver: "CVODE",
          stopTime: 100,
          trajectoryArtifacts: [{ name: "traj.csv", content: "t,x\n0,1\n" }],
        },
        part11Signature: {
          signer: "Dr. Elena Rostova",
          role: "QA Reviewer",
          meaning: "review",
          signedAtUtc: "2026-12-06T01:05:00.000Z",
        },
      },
      kp.privateKeyPem,
    );

    // 1. Tamper OMEX file content
    const tamperedOmexFile: GxpBioPharmaDossier = structuredClone(dossier);
    tamperedOmexFile.omex.files[0]!.content = Buffer.from("<sbml><model id='hacked'/></sbml>", "utf8").toString(
      "base64",
    );
    const resOmex = verifyGxpBioPharmaDossier(tamperedOmexFile, kp.publicKeyPem);
    assert.equal(resOmex.valid, false);
    assert.equal(resOmex.artifactsValid, false);
    assert.equal(resOmex.digestValid, false);
    assert.equal(resOmex.signatureValid, false);
    assert.ok(resOmex.mismatchedArtifacts.some((a) => a.startsWith("omex/")));

    // 2. Tamper PEtab measurement table content
    const tamperedPetab: GxpBioPharmaDossier = structuredClone(dossier);
    tamperedPetab.petab!.measurementsTsv.content = tamperedPetab.petab!.measurementsTsv.content.replace("2.4", "99.9");
    const resPetab = verifyGxpBioPharmaDossier(tamperedPetab, kp.publicKeyPem);
    assert.equal(resPetab.valid, false);
    assert.equal(resPetab.artifactsValid, false);
    assert.equal(resPetab.digestValid, false);
    assert.equal(resPetab.signatureValid, false);
    assert.ok(resPetab.mismatchedArtifacts.includes("petab/measurements.tsv"));

    // 3. Tamper BatchML XML content
    const tamperedBatchMl: GxpBioPharmaDossier = structuredClone(dossier);
    tamperedBatchMl.batchMl!.xml.content = tamperedBatchMl.batchMl!.xml.content.replace("PH-EQUIL", "PH-BYPASS");
    const resBatchMl = verifyGxpBioPharmaDossier(tamperedBatchMl, kp.publicKeyPem);
    assert.equal(resBatchMl.valid, false);
    assert.equal(resBatchMl.artifactsValid, false);
    assert.equal(resBatchMl.digestValid, false);
    assert.equal(resBatchMl.signatureValid, false);
    assert.ok(resBatchMl.mismatchedArtifacts.includes("batchml/master-recipe.xml"));

    // 4. Tamper simulation provenance parameter
    const tamperedProv: GxpBioPharmaDossier = structuredClone(dossier);
    tamperedProv.simulationProvenance.stopTime = 9999;
    const resProv = verifyGxpBioPharmaDossier(tamperedProv, kp.publicKeyPem);
    assert.equal(resProv.valid, false);
    assert.equal(resProv.artifactsValid, false);
    assert.equal(resProv.digestValid, false);
    assert.equal(resProv.signatureValid, false);
    assert.ok(resProv.mismatchedArtifacts.includes("simulationProvenance"));
  });

  it("detects invalid Ed25519 signature and wrong public key", () => {
    const kp1 = generateSigningKeyPair("ed25519");
    const kp2 = generateSigningKeyPair("ed25519");

    const dossier = buildGxpBioPharmaDossier(
      {
        studyOrBatchId: "LOT-SIG-TEST",
        organization: "BioSim Therapeutics Inc.",
        omex: createValidOmexBytes(),
        simulationProvenance: { modelId: "mab_fedbatch", solver: "CVODE" },
        part11Signature: {
          signer: "Dr. Elena Rostova",
          role: "Qualified Person",
          meaning: "approval",
        },
      },
      kp1.privateKeyPem,
    );

    const tamperedSig: GxpBioPharmaDossier = {
      ...dossier,
      ed25519SignatureBase64Url: `AAAA${dossier.ed25519SignatureBase64Url.slice(4)}`,
    };
    const resSig = verifyGxpBioPharmaDossier(tamperedSig, kp1.publicKeyPem);
    assert.equal(resSig.valid, false);
    assert.equal(resSig.artifactsValid, true);
    assert.equal(resSig.digestValid, true);
    assert.equal(resSig.part11Valid, true);
    assert.equal(resSig.signatureValid, false);

    const resWrongKey = verifyGxpBioPharmaDossier(dossier, kp2.publicKeyPem);
    assert.equal(resWrongKey.valid, false);
    assert.equal(resWrongKey.signatureValid, false);
  });

  it("detects missing or invalid 21 CFR Part 11 required fields during verification and construction", () => {
    const kp = generateSigningKeyPair("ed25519");
    const dossier = buildGxpBioPharmaDossier(
      {
        studyOrBatchId: "LOT-P11-TEST",
        organization: "BioSim Therapeutics Inc.",
        omex: createValidOmexBytes(),
        simulationProvenance: { modelId: "mab_fedbatch", solver: "CVODE" },
        part11Signature: {
          signer: "Dr. Elena Rostova",
          role: "QA Lead",
          meaning: "approval",
          signedAtUtc: "2026-12-06T01:10:00.000Z",
        },
      },
      kp.privateKeyPem,
    );

    const missingSigner = structuredClone(dossier);
    missingSigner.part11Signature.signer = "   ";
    const resMissingSigner = verifyGxpBioPharmaDossier(missingSigner, kp.publicKeyPem);
    assert.equal(resMissingSigner.valid, false);
    assert.equal(resMissingSigner.part11Valid, false);
    assert.ok(resMissingSigner.missingPart11Fields.includes("signer"));

    const missingRoleAndMeaning = structuredClone(dossier);
    missingRoleAndMeaning.part11Signature.role = "";
    missingRoleAndMeaning.part11Signature.meaning = "";
    missingRoleAndMeaning.part11Signature.signedAtUtc = "not-a-utc-timestamp";
    const resMultipleMissing = verifyGxpBioPharmaDossier(missingRoleAndMeaning, kp.publicKeyPem);
    assert.equal(resMultipleMissing.valid, false);
    assert.equal(resMultipleMissing.part11Valid, false);
    assert.ok(resMultipleMissing.missingPart11Fields.includes("role"));
    assert.ok(resMultipleMissing.missingPart11Fields.includes("meaning"));
    assert.ok(resMultipleMissing.missingPart11Fields.includes("signedAtUtc"));

    // Construction rejects missing Part 11 fields and invalid OMEX bundles
    assert.throws(
      () =>
        buildGxpBioPharmaDossier(
          {
            studyOrBatchId: "LOT-BAD-P11",
            organization: "BioSim Therapeutics Inc.",
            omex: createValidOmexBytes(),
            simulationProvenance: { modelId: "mab_fedbatch", solver: "CVODE" },
            part11Signature: {
              signer: "",
              role: "QA Lead",
              meaning: "approval",
            },
          },
          kp.privateKeyPem,
        ),
      /21 CFR Part 11/,
    );

    assert.throws(
      () =>
        buildGxpBioPharmaDossier(
          {
            studyOrBatchId: "LOT-BAD-OMEX",
            organization: "BioSim Therapeutics Inc.",
            omex: { manifest: [], manifestXml: "", files: {} },
            simulationProvenance: { modelId: "mab_fedbatch", solver: "CVODE" },
            part11Signature: {
              signer: "Dr. Elena Rostova",
              role: "QA Lead",
              meaning: "approval",
            },
          },
          kp.privateKeyPem,
        ),
      /COMBINE \.omex validation failed/,
    );
  });
});
