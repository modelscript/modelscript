// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BFO,
  buildSemanticComplianceDossier,
  checkOntologicalBisimulation,
  IOF,
  PHYSICAL_DOMAINS,
  propagateSystemReliability,
  RELATIONS,
  runBfoIofConformanceSuite,
  runPolyglotOntologyAudit,
  SemanticComponentCatalog,
  SemanticHistoryLog,
  verifyAndImportSupplierDossier,
} from "../src/index.js";

test("verifyAndImportSupplierDossier rejects tampered bundles and namespaces trusted public axioms", () => {
  const publicAxioms = [
    { type: "IndividualDeclaration" as const, iri: "PinOut" },
    { type: "ClassAssertion" as const, classIri: PHYSICAL_DOMAINS.ElectricalPort, individualIri: "PinOut" },
    { type: "SubClassOf" as const, subClassIri: "InternalSecretEq", superClassIri: "proprietary:Secret" },
  ];
  const report = runPolyglotOntologyAudit({ sources: [] });
  const dossier = buildSemanticComplianceDossier({
    axiomsByGraph: { supplier: publicAxioms },
    auditReport: report,
    shaclProfile: "advisory",
    generatedAt: "2026-12-05T00:00:00.000Z",
  });

  const ok = verifyAndImportSupplierDossier({ supplierId: "bosch", dossier, publicAxioms });
  assert.equal(ok.trusted, true);
  assert.ok(ok.importedAxioms.some((a) => a.type === "ClassAssertion" && a.individualIri === "supplier:bosch:PinOut"));
  assert.equal(
    ok.importedAxioms.some((a) => JSON.stringify(a).includes("Secret")),
    false,
    "strictInterfaceOnly must strip proprietary internal equations/axioms",
  );

  const tampered = verifyAndImportSupplierDossier({
    supplierId: "bosch",
    dossier: { ...dossier, trigPayload: `${dossier.trigPayload}\n# tamper` },
    publicAxioms,
  });
  assert.equal(tampered.trusted, false);
});

test("SemanticComponentCatalog discovers multi-hop physical domain adapter chains", () => {
  const catalog = new SemanticComponentCatalog();
  const singleHop = catalog.findAdapterChain(
    PHYSICAL_DOMAINS.ElectricalPort,
    PHYSICAL_DOMAINS.MechanicalRotationalPort,
  );
  assert.ok(singleHop.some((s) => s.hops === 1 && s.modelicaSnippet.includes("EMF")));

  const twoHop = catalog.findAdapterChain(PHYSICAL_DOMAINS.ElectricalPort, PHYSICAL_DOMAINS.HydraulicPort, 2);
  assert.ok(twoHop.some((s) => s.hops === 2 && s.modelicaSnippet.includes("ControlledPump")));
});

test("SemanticHistoryLog attributes safety margin regression to the exact commit", () => {
  const log = new SemanticHistoryLog();
  log.appendSnapshot({
    commitSha: "c111",
    timestampIso: "2026-12-01T10:00:00Z",
    changedFiles: ["motor.mo"],
    verdicts: [{ entityIri: "sysml2:ReqThermal", status: "verified", oracleName: "Safety", safetyMargin: 0.25 }],
  });
  log.appendSnapshot({
    commitSha: "c222",
    timestampIso: "2026-12-02T10:00:00Z",
    changedFiles: ["enclosure.step", "driver.cir"],
    verdicts: [{ entityIri: "sysml2:ReqThermal", status: "verified", oracleName: "Safety", safetyMargin: 0.08 }],
  });

  const roundtrip = SemanticHistoryLog.parseJsonl(log.serializeJsonl());
  const blame = roundtrip.blameMarginRegression("sysml2:ReqThermal", 0.15);
  assert.equal(blame.found, true);
  assert.equal(blame.regressedAtCommit, "c222");
  assert.equal(blame.previousMargin, 0.25);
  assert.equal(blame.newMargin, 0.08);
  assert.deepEqual(blame.suspectFiles, ["enclosure.step", "driver.cir"]);
});

test("propagateSystemReliability computes series/parallel failure probabilities and SIL ratings", () => {
  const axioms = [
    {
      type: "ObjectPropertyAssertion" as const,
      propertyIri: RELATIONS.has_part,
      subjectIri: "sys:FCS",
      objectIri: "sys:CPU1",
    },
    {
      type: "ObjectPropertyAssertion" as const,
      propertyIri: RELATIONS.has_part,
      subjectIri: "sys:FCS",
      objectIri: "sys:CPU2",
    },
    {
      type: "ObjectPropertyAssertion" as const,
      propertyIri: "iof:redundant_with",
      subjectIri: "sys:CPU1",
      objectIri: "sys:CPU2",
    },
  ];
  const report = propagateSystemReliability("sys:FCS", axioms, [
    { entityIri: "sys:CPU1", failureProbability: 1e-2, uncertaintyHalfWidth: 1e-3 },
    { entityIri: "sys:CPU2", failureProbability: 1e-2, uncertaintyHalfWidth: 1e-3 },
  ]);

  // Redundant CPUs: P_f = 1e-2 * 1e-2 = 1e-4 -> SIL-4
  assert.ok(report.failureProbability <= 1.01e-4);
  assert.equal(report.silRating, "SIL-4");
});

test("runBfoIofConformanceSuite passes all 12 BFO 2020 & IOF Core formal checks", () => {
  const suite = runBfoIofConformanceSuite();
  assert.equal(suite.total, 12);
  assert.equal(suite.failed, 0, JSON.stringify(suite.results.filter((r) => !r.passed)));
  assert.equal(suite.passRate, 1);
});

test("checkOntologicalBisimulation flags port domain drifts, dropped requirements, and category drifts", () => {
  const source = [
    { type: "ClassAssertion" as const, classIri: PHYSICAL_DOMAINS.ElectricalPort, individualIri: "sysml2:p1" },
    { type: "ClassAssertion" as const, classIri: BFO.Process, individualIri: "sysml2:Act" },
    {
      type: "ObjectPropertyAssertion" as const,
      propertyIri: RELATIONS.satisfies,
      subjectIri: "sysml2:Act",
      objectIri: "sysml2:Req1",
    },
  ];
  const target = [
    { type: "ClassAssertion" as const, classIri: PHYSICAL_DOMAINS.ThermalPort, individualIri: "modelica:p1" },
    { type: "ClassAssertion" as const, classIri: IOF.Component, individualIri: "modelica:Act" },
  ];

  const bisim = checkOntologicalBisimulation(source, target);
  assert.equal(bisim.preserved, false);
  assert.equal(bisim.portDomainDrifts.length, 1);
  assert.equal(bisim.droppedRequirements.length, 1);
  assert.equal(bisim.categoryDrifts.length, 1);
  assert.ok(bisim.preservationScore < 1);
});
