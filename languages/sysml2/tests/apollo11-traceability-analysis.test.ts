// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import type { QueryDB } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { formatSysML2Value, projectToLegacyScalar } from "../src/exact-value.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../src/factory.js";
import { evaluateAnalysisCase, evaluateAnalysisCaseByName, SysML2ModelEvaluator } from "../src/model-evaluator.js";
import { findRelationshipsTargeting, requirementSatisfactionQueries } from "../src/queries.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");
const apollo11Root = path.resolve(__dirname, "../../../.cache/benchmarks/apollo-11-sysml-v2");

async function loadMultiFileDb(files: Array<{ uri: string; source: string }>): Promise<QueryDB> {
  const { parser } = await createWasmParser(sysmlWasm);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as any);

  const sourceMap = new Map<string, string>();
  for (const f of files) {
    sourceMap.set(f.uri, f.source);
    ws.register(
      f.uri,
      () => {
        const tree = parser.parse(f.source);
        return tree ? (tree.rootNode as any) : null;
      },
      f.source,
    );
  }

  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (s, e, entry) => {
      const src = entry?.resourceId ? sourceMap.get(entry.resourceId) : undefined;
      return src ? src.slice(s, e) : null;
    },
    getNode: () => null,
  });
  return qe.toQueryDB();
}

describe("Apollo 11 Analysis, Calculations, Mission Execution & Traceability", () => {
  it("evaluates reflective .subparts, istype PowerProvider/PowerConsumer, power rollups, and SystemPowerAnalysis", async () => {
    const src = `
      package CoSMAPowerFixture {
        private import ISQ::*;
        private import SI::*;
        private import Parts::*;
        private import NumericalFunctions::*;

        abstract part def HardwareComponent {
          attribute mass :> ISQ::mass;
        }
        abstract part def PowerProvider :> HardwareComponent {
          attribute powerGenerated :> ISQ::power default 0 [W];
        }
        abstract part def PowerConsumer :> HardwareComponent {
          attribute powerLoad :> ISQ::power;
        }
        part def System;
        part def SystemOfSystems :> System {
          part constituentSystems[*] : System;
        }

        part def CommandModule :> HardwareComponent, PowerConsumer {
          attribute :>> mass = 5840 [kg];
          attribute :>> powerLoad = 2000 [W];
        }
        part def ServiceModule :> HardwareComponent, PowerConsumer, PowerProvider {
          attribute :>> mass = 24600 [kg];
          attribute :>> powerGenerated = 3 [kW];
          attribute :>> powerLoad = 500 [W];
        }
        part def CommandServiceModule :> HardwareComponent, PowerConsumer, PowerProvider {
          part commandModule : CommandModule;
          part serviceModule : ServiceModule;
          attribute :>> powerGenerated = serviceModule.powerGenerated;
          attribute :>> powerLoad = commandModule.powerLoad + serviceModule.powerLoad;
        }
        part def 'CSM-107' :> CommandServiceModule;
        part def InstrumentUnit :> HardwareComponent, PowerConsumer {
          attribute :>> mass = 1950 [kg];
          attribute :>> powerLoad = 450 [W];
        }
        part def Spacecraft :> System {
          part csmBase : CommandServiceModule;
        }
        part def ApolloMissionSystem :> SystemOfSystems {
          part iu : InstrumentUnit :> constituentSystems;
          part spacecraft : Spacecraft :> constituentSystems {
            individual part csm : 'CSM-107' :>> csmBase;
          }
        }

        calc def rollupPowerGeneration {
          in system : System;
          return :> ISQ::power = system.subparts->select {
            in sys : Part;
            sys istype PowerProvider
          }
          ->collect {
            in sys : PowerProvider;
            sys.powerGenerated
          }
          ->sum();
        }

        calc def rollupPowerConsumption {
          in system : System;
          return :> ISQ::power = system.subparts->select {
            in sys : Part;
            sys istype PowerConsumer
          }
          ->collect {
            in sys : PowerConsumer;
            sys.powerLoad
          }
          ->sum();
        }

        calc def calculatePowerMargin {
          in sourcePower :> ISQ::power;
          in totalLoadPower :> ISQ::power;
          return powerMargin :> ISQ::power = sourcePower - totalLoadPower;
        }

        analysis def SystemPowerAnalysis {
          subject systemToAnalyze : System;
          out totalPowerGenerated :> ISQ::power = rollupPowerGeneration(systemToAnalyze);
          out totalPowerLoad :> ISQ::power = rollupPowerConsumption(systemToAnalyze);
          out powerMargin :> ISQ::power = calculatePowerMargin(totalPowerGenerated, totalPowerLoad);
          assert constraint {
            powerMargin > 0[W]
          }
        }

        analysis Apollo11PowerAnalysis : SystemPowerAnalysis {
          subject apollo11System : ApolloMissionSystem;
        }

        analysis ViolatedPowerAnalysis : SystemPowerAnalysis {
          subject apollo11System : ApolloMissionSystem;
          out :>> totalPowerLoad :> ISQ::power = 10000 [W];
        }

        part sys : ApolloMissionSystem[1];
        attribute genTotal = rollupPowerGeneration(sys);
        attribute loadTotal = rollupPowerConsumption(sys);
        attribute marginVal = calculatePowerMargin(genTotal, loadTotal);
      }
    `;

    const db = await loadMultiFileDb([{ uri: "file:///workspace/CoSMAPowerFixture.sysml", source: src }]);
    const ev = new SysML2ModelEvaluator(db);

    // 1. Direct .subparts + :>> deduplication (csm replaces csmBase, so csm + serviceModule = 3kW + 3kW = 6000 W)
    const subparts = ev.evaluateExpression("sys.subparts", ev.resolveQualified("CoSMAPowerFixture")!);
    assert.strictEqual(subparts.kind, "sequence");
    if (subparts.kind === "sequence") {
      // Expected parts: iu, spacecraft, csm (redefining csmBase), commandModule, serviceModule -> 5 parts
      assert.strictEqual(
        subparts.items.length,
        5,
        `Expected 5 subparts without duplicate csmBase, got ${subparts.items.length}`,
      );
    }

    const gen = ev.evaluateFeature(ev.resolveQualified("CoSMAPowerFixture::genTotal")!);
    assert.strictEqual(gen.kind, "quantity");
    assert.strictEqual(projectToLegacyScalar(gen), 6000);

    const load = ev.evaluateFeature(ev.resolveQualified("CoSMAPowerFixture::loadTotal")!);
    assert.strictEqual(load.kind, "quantity");
    // iu(450) + csm(2500) + cm(2000) + sm(500) = 5450 W
    assert.strictEqual(projectToLegacyScalar(load), 5450);

    const margin = ev.evaluateFeature(ev.resolveQualified("CoSMAPowerFixture::marginVal")!);
    assert.strictEqual(projectToLegacyScalar(margin), 550);

    // 2. evaluateAnalysisCase & evaluateAnalysisCaseByName on inherited analysis
    const res = evaluateAnalysisCaseByName(db, "Apollo11PowerAnalysis");
    assert.strictEqual(res.name, "Apollo11PowerAnalysis");
    assert.strictEqual(res.subjectName, "apollo11System");
    assert.strictEqual(projectToLegacyScalar(res.outputs["totalPowerGenerated"]!), 6000);
    assert.strictEqual(projectToLegacyScalar(res.outputs["totalPowerLoad"]!), 5450);
    assert.strictEqual(projectToLegacyScalar(res.outputs["powerMargin"]!), 550);
    assert.strictEqual(res.constraints.length, 1);
    assert.strictEqual(res.constraints[0]!.verdict, "satisfied");
    assert.deepStrictEqual(res.diagnostics, []);

    // 3. Violated constraint on overridden totalPowerLoad
    const violatedRes = evaluateAnalysisCaseByName(db, "CoSMAPowerFixture::ViolatedPowerAnalysis");
    assert.strictEqual(projectToLegacyScalar(violatedRes.outputs["powerMargin"]!), -4000);
    assert.strictEqual(violatedRes.constraints[0]!.verdict, "violated");
    assert.ok(violatedRes.diagnostics.some((d) => d.includes("violated")));
  });

  it("evaluates calculateReliability (eulerNumber), orbital delta-V (fractional exponents + units), sumCosts, evaluateMissionSuccess, sumGrossMass tuples, and multi-valued engines", async () => {
    const src = `
      package Apollo11CalcsAndAnalysis {
        private import ScalarValues::*;
        private import ISQ::*;
        private import SI::*;
        private import NumericalFunctions::*;

        part def MassedComponent {
          part subcomponents : MassedComponent [*] default null;
          attribute mass :> ISQ::mass;
          attribute totalMass :> ISQ::mass = mass + sum(subcomponents.totalMass);
        }
        part def RocketEngine {
          attribute specificImpulseVacuum :> ISQ::duration;
        }
        part def 'F-1' :> RocketEngine {
          attribute :>> specificImpulseVacuum = 304 ['s'];
        }
        part def RocketStage :> MassedComponent {
          attribute propellantMass :> ISQ::mass;
          attribute dryMass :> ISQ::mass;
          attribute :>> mass = dryMass + propellantMass;
          part engines[1..*] : RocketEngine;
        }
        part def 'S-II' :> RocketStage {
          attribute :>> propellantMass = 443000 [kg];
          attribute :>> dryMass = 36200 [kg];
          part engine1 : 'F-1';
          part engine2 : 'F-1';
          part :>> engines[2] = (engine1, engine2);
        }
        part def 'S-IVB' :> RocketStage {
          attribute :>> propellantMass = 109500 [kg];
          attribute :>> dryMass = 13500 [kg];
          part engine : 'F-1';
          part :>> engines[1] = (engine);
        }

        part def MissionIndividual {
          attribute failureRate :> ISQ::frequency = 1.5E-6 [1/h];
          attribute plannedDuration :> ISQ::duration = 195.3 [h];
          attribute rdCost = 5E9 ['$'];
          attribute mfgCost = 3E9 ['$'];
          attribute opsCost = 1E9 ['$'];
          attribute persCost = 2E9 ['$'];
          attribute crewReturnedSafely : Boolean = true;
          attribute softLandingAchieved : Boolean = true;
          attribute requiredSamplesReturned : Boolean = true;
          attribute instrumentsDeployed : Boolean = true;
          attribute oxygenRatio = 21['%'];
          part s1 : 'S-II';
          part s2 : 'S-IVB';
        }

        calc def calculateReliability {
          in failureRate :> ISQ::frequency;
          in missionTime :> ISQ::duration;
          return reliability : Real = eulerNumber^(-(failureRate * missionTime));
        }

        calc def calculateTliDeltaV {
          in mu_Earth;
          in r_leo :> ISQ::length;
          in r_apoapsis :> ISQ::length;
          return deltaV :> ISQ::speed = (mu_Earth * (2/r_leo - 2/(r_leo + r_apoapsis)))^(1/2) - (mu_Earth / r_leo)^(1/2);
        }

        calc def calculateLoiDeltaV {
          in v_inf :> ISQ::speed;
          in mu_Moon;
          in r_periapsis :> ISQ::length;
          return deltaV :> ISQ::speed = (v_inf^2 + 2*mu_Moon/r_periapsis)^(1/2) - (mu_Moon/r_periapsis)^(1/2);
        }

        calc def sumCosts {
          in r_d;
          in mfg;
          in ops;
          in personnel;
          return total = r_d + mfg + ops + personnel;
        }

        calc def evaluateMissionSuccess {
          in crewSafe : Boolean;
          in landed : Boolean;
          in samplesReturned : Boolean;
          in instrumentsDeployed : Boolean;
          return isSuccess : Boolean = crewSafe and landed and samplesReturned and instrumentsDeployed;
        }

        calc def sumGrossMass {
          in components : MassedComponent[*];
          return totalMass :> ISQ::mass = sum(components.totalMass);
        }

        analysis MissionSuiteAnalysis {
          subject m : MissionIndividual;

          stack = (m.s1, m.s2);
          s1Isps = m.s1.engines.specificImpulseVacuum;
          tliDv = calculateTliDeltaV(3.986E14 ['m³⋅s⁻²'], 6563 ['km'], 384400 ['km']);
          loiDv = calculateLoiDeltaV(1000 ['m⋅s⁻¹'], 4.9E12 ['m³⋅s⁻²'], 1839 ['km']);

          out cmReliability : Real = calculateReliability(m.failureRate, m.plannedDuration);
          out cmReliabilityDays : Real = calculateReliability(m.failureRate, 8.1375 [day]);
          out totalMissionCost = sumCosts(m.rdCost, m.mfgCost, m.opsCost, m.persCost);
          out stackMass :> ISQ::mass = sumGrossMass(stack);
          out overallMissionSuccess : Boolean = evaluateMissionSuccess(
            m.crewReturnedSafely,
            m.softLandingAchieved,
            m.requiredSamplesReturned,
            m.instrumentsDeployed
          );
          out oxygenFraction = m.oxygenRatio;
          out tliDeltaV = tliDv;
          out loiDeltaV = loiDv;
          out engineIsps = s1Isps;

          assert constraint successCheck {
            overallMissionSuccess = true;
          }
          assert constraint reliabilityCheck {
            cmReliability > 0.999 and tliDeltaV > 3000 ['m⋅s⁻¹'] and loiDeltaV > 800 ['m⋅s⁻¹']
          }
        }
      }
    `;

    const db = await loadMultiFileDb([{ uri: "file:///workspace/Apollo11CalcsAndAnalysis.sysml", source: src }]);
    const analysisSym = db.byName("MissionSuiteAnalysis").find((s) => s.ruleName === "AnalysisCaseUsage")!;
    assert.ok(analysisSym);

    const res = evaluateAnalysisCase(db, analysisSym);
    assert.deepStrictEqual(res.diagnostics, []);

    // Reliability: exp(-1.5e-6 * 195.3) = 0.9997070929...
    const expectedRel = Math.exp(-1.5e-6 * 195.3);
    const relVal = projectToLegacyScalar(res.outputs["cmReliability"]!) as number;
    assert.ok(Math.abs(relVal - expectedRel) < 1e-12, `Expected ~${expectedRel}, got ${relVal}`);

    // Unit conversion: 8.1375 day == 195.3 h -> identical reliability
    const relDaysVal = projectToLegacyScalar(res.outputs["cmReliabilityDays"]!) as number;
    assert.ok(Math.abs(relDaysVal - expectedRel) < 1e-12);

    // Total cost: 5E9 + 3E9 + 1E9 + 2E9 = 11E9 [$]
    assert.strictEqual(projectToLegacyScalar(res.outputs["totalMissionCost"]!), 11_000_000_000);

    // Tuple stack gross mass: (443000 + 36200) + (109500 + 13500) = 479200 + 123000 = 602200 kg
    assert.strictEqual(projectToLegacyScalar(res.outputs["stackMass"]!), 602_200);

    // Percent conversion: 21['%'] -> 0.21
    assert.strictEqual(formatSysML2Value(res.outputs["oxygenFraction"]!), "0.21");

    // Multi-valued projection: m.s1.engines.specificImpulseVacuum -> (304 [s], 304 [s])
    const isps = res.outputs["engineIsps"]!;
    assert.strictEqual(isps.kind, "sequence");
    if (isps.kind === "sequence") {
      assert.strictEqual(isps.items.length, 2);
      assert.strictEqual(projectToLegacyScalar(isps.items[0]!), 304);
      assert.strictEqual(projectToLegacyScalar(isps.items[1]!), 304);
    }

    // Orbital delta-V with fractional ^(1/2) and Unicode units ['m³⋅s⁻²'] / ['m⋅s⁻¹'] / ['km']
    const tliDv = projectToLegacyScalar(res.outputs["tliDeltaV"]!) as number;
    const expectedTli = Math.sqrt(3.986e14 * (2 / 6.563e6 - 2 / (6.563e6 + 3.844e8))) - Math.sqrt(3.986e14 / 6.563e6);
    assert.ok(Math.abs(tliDv - expectedTli) < 1e-6, `Expected TLI dV ~${expectedTli}, got ${tliDv}`);

    const loiDv = projectToLegacyScalar(res.outputs["loiDeltaV"]!) as number;
    const expectedLoi = Math.sqrt(1000 ** 2 + (2 * 4.9e12) / 1.839e6) - Math.sqrt(4.9e12 / 1.839e6);
    assert.ok(Math.abs(loiDv - expectedLoi) < 1e-6, `Expected LOI dV ~${expectedLoi}, got ${loiDv}`);

    // Mission success & single '=' equality constraint
    assert.deepStrictEqual(res.outputs["overallMissionSuccess"], { kind: "boolean", value: true });
    assert.strictEqual(res.constraints.length, 2);
    assert.strictEqual(res.constraints[0]!.verdict, "satisfied");
    assert.strictEqual(res.constraints[1]!.verdict, "satisfied");
  });

  it("evaluates OccurrenceFunctions::isDuring(phase) on timeslice and snapshot contexts", async () => {
    const src = `
      package ExecutionTimelineTest {
        private import ISQ::*;
        private import SI::*;
        private import OccurrenceFunctions::*;

        part def Mission {
          exhibit state apollo11Phases {
            state preparation;
            state launch;
            state poweredDescent;
          }
        }

        individual part apollo11MissionIndividual : Mission {
          timeslice crewIngress {
            assert constraint { isDuring(apollo11Phases.preparation) }
            snapshot atIngress {
              attribute missionTime :> ISQ::time = -9000 ['s'];
            }
          }
          then timeslice liftoff {
            assert constraint { isDuring(apollo11Phases.launch) }
            attribute startTime :> ISQ::time = 0 ['s'];
            attribute endTime :> ISQ::time = 540 ['s'];
          }
        }
      }
    `;

    const db = await loadMultiFileDb([{ uri: "file:///workspace/ExecutionTimelineTest.sysml", source: src }]);
    const ev = new SysML2ModelEvaluator(db);

    const crewIngress = db.byName("crewIngress").find((s) => s.ruleName === "OccurrenceUsage")!;
    const atIngress = db.byName("atIngress").find((s) => s.ruleName === "OccurrenceUsage")!;
    const liftoff = db.byName("liftoff").find((s) => s.ruleName === "OccurrenceUsage")!;
    assert.ok(crewIngress && atIngress && liftoff);

    // Matching phase -> true
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.preparation)", crewIngress), {
      kind: "boolean",
      value: true,
    });
    // Non-matching phase -> false (not undecided)
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.launch)", crewIngress), {
      kind: "boolean",
      value: false,
    });
    // Non-existent phase -> false
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.unknownPhase)", crewIngress), {
      kind: "boolean",
      value: false,
    });
    // Child snapshot inherits enclosing timeslice phase membership
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.preparation)", atIngress), {
      kind: "boolean",
      value: true,
    });
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.launch)", atIngress), {
      kind: "boolean",
      value: false,
    });
    // Liftoff matches launch
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.launch)", liftoff), {
      kind: "boolean",
      value: true,
    });
  });

  it("resolves cross-file satisfy and refines traceability across Requirements and Specification packages", async () => {
    const reqSrc = `
      package RequirementsPkg {
        requirement def LunarSoftLandingReq {
          doc /* The lander shall achieve a soft lunar landing. */
          attribute maxTouchdownSpeed = 3 ['m/s'];
          require constraint { maxTouchdownSpeed <= 3 ['m/s'] }
        }
        requirement def RefinedTouchdownReq :> LunarSoftLandingReq {
          doc /* Refines LunarSoftLandingReq with tighter vertical speed limit. */
          attribute verticalSpeed = 1.5 ['m/s'];
          require constraint { verticalSpeed <= 2 ['m/s'] }
        }
      }
    `;
    const sysSrc = `
      package DesignPkg {
        part def LunarModule {
          attribute verticalSpeed = 1.5 ['m/s'];
        }
        part lm : LunarModule[1];
      }
    `;
    const specSrc = `
      package SpecificationPkg {
        private import RequirementsPkg::*;
        private import DesignPkg::*;

        requirement apolloSpec {
          subject lm : LunarModule;
          requirement 'clr-R050' : RefinedTouchdownReq;
          satisfy 'clr-R050' by DesignPkg::lm;
        }
      }
    `;

    const db = await loadMultiFileDb([
      { uri: "file:///workspace/RequirementsPkg.sysml", source: reqSrc },
      { uri: "file:///workspace/DesignPkg.sysml", source: sysSrc },
      { uri: "file:///workspace/SpecificationPkg.sysml", source: specSrc },
    ]);

    const ev = new SysML2ModelEvaluator(db);
    const clrR050 = ev.resolveQualified("SpecificationPkg::apolloSpec::clr-R050")!;
    assert.ok(clrR050, "Expected clr-R050 RequirementUsage");

    const satEdges = findRelationshipsTargeting(db, clrR050, clrR050.name, ["SatisfyRequirementUsage"]);
    assert.strictEqual(satEdges.length, 1);
    assert.strictEqual(requirementSatisfactionQueries.isSatisfied(db, clrR050), true);
    assert.strictEqual(requirementSatisfactionQueries.verificationStatus(db, clrR050), "satisfied");

    // Verify specialization/refinement link from RefinedTouchdownReq -> LunarSoftLandingReq
    const refinedDef = ev.resolveQualified("RequirementsPkg::RefinedTouchdownReq")!;
    assert.ok(refinedDef);
    const chain = ev.collectTypeChain(refinedDef);
    assert.ok(chain.some((s) => s.name === "LunarSoftLandingReq"));
  });

  it("evaluates real Apollo 11 benchmark calculations & analyses when .cache benchmark is present", async (t) => {
    if (!fs.existsSync(apollo11Root)) {
      t.skip("Apollo 11 benchmark cache not present");
      return;
    }

    const relPaths = [
      "CoSMA/CoSMAQuantitiesAndUnitsPackage.sysml",
      "CoSMA/CoSMAPackage.sysml",
      "Logical/LogicalComponentsPackage.sysml",
      "Technical/TechnicalPortsPackage.sysml",
      "Technical/TechnicalComponentsPackage.sysml",
      "Technical/TechnicalIndividualsPackage.sysml",
      "Technical/SystemPackage.sysml",
      "Purpose/MissionPhasesPackage.sysml",
      "Purpose/MissionPackage.sysml",
      "Execution/Apollo11MissionExecutionPackage.sysml",
      "Analysis/CalculationsPackage.sysml",
      "Analysis/AnalysisPackage.sysml",
    ];
    const files = relPaths.map((rel) => {
      const full = path.join(apollo11Root, rel);
      return { uri: `file://${full}`, source: fs.readFileSync(full, "utf8") };
    });

    const db = await loadMultiFileDb(files);
    const ev = new SysML2ModelEvaluator(db);

    // 1. Apollo11MissionCostAnalysis
    const costRes = evaluateAnalysisCaseByName(db, "Apollo11MissionCostAnalysis");
    assert.strictEqual(projectToLegacyScalar(costRes.outputs["totalMissionCost"]!), 11_000_000_000);
    assert.deepStrictEqual(costRes.diagnostics, []);

    // 2. Apollo11MissionSuccessAnalysis bound to apollo11MissionIndividual
    const missionIndiv = db.byName("apollo11MissionIndividual").find((s) => s.ruleName === "PartUsage")!;
    assert.ok(missionIndiv);
    const successRes = evaluateAnalysisCaseByName(db, "Apollo11MissionSuccessAnalysis", missionIndiv);
    assert.deepStrictEqual(successRes.outputs["overallMissionSuccess"], { kind: "boolean", value: true });
    assert.strictEqual(successRes.constraints[0]!.verdict, "satisfied");

    // 3. Apollo11LifecycleReliabilityAnalysis (cm & sm reliability)
    const relRes = evaluateAnalysisCaseByName(db, "Apollo11LifecycleReliabilityAnalysis");
    const cmRel = projectToLegacyScalar(relRes.outputs["cmReliability"]!) as number;
    const smRel = projectToLegacyScalar(relRes.outputs["smReliability"]!) as number;
    assert.ok(Math.abs(cmRel - Math.exp(-1.5e-6 * 195.3)) < 1e-12);
    assert.ok(Math.abs(smRel - Math.exp(-2.0e-6 * 195.3)) < 1e-12);

    // 4. SystemPowerAnalysis evaluated with Apollo11MissionSystem subject
    const sysDef = ev.resolveQualified("SystemPackage::Apollo11MissionSystem")!;
    assert.ok(sysDef);
    const powerRes = evaluateAnalysisCaseByName(db, "SystemPowerAnalysis", sysDef);
    assert.strictEqual(projectToLegacyScalar(powerRes.outputs["totalPowerGenerated"]!), 12000);
    assert.strictEqual(projectToLegacyScalar(powerRes.outputs["totalPowerLoad"]!), 9900);
    assert.strictEqual(projectToLegacyScalar(powerRes.outputs["powerMargin"]!), 2100);
    assert.strictEqual(powerRes.constraints[0]!.verdict, "satisfied");

    // 5. Real Apollo 11 timeslice isDuring check
    const crewIngress = db.byName("crewIngress").find((s) => s.ruleName === "OccurrenceUsage")!;
    assert.ok(crewIngress);
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.preparation)", crewIngress), {
      kind: "boolean",
      value: true,
    });
    assert.deepStrictEqual(ev.evaluateExpression("isDuring(apollo11Phases.launch)", crewIngress), {
      kind: "boolean",
      value: false,
    });
  });
});
