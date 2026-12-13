// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  loadEmbeddedKerMLStdlib,
  registerSysmlWasmParser,
  SysML2ErrorCode,
} from "../src/index.js";
import {
  checkActionControlNodes,
  checkActionPayloadAndAssignment,
  checkFeatureChainingValidity,
  checkFeatureModifierLegality,
  checkFlowDirectionAndMultiplicity,
  checkIncoseGtwrExtended,
  checkIsqDimensionlessLiteral,
  checkMetadataTargetMetaclass,
  checkVerificationVerdictAndActors,
  kermlNormativeExtendedLints,
  runKermlNormativeExtendedChecks,
  runKermlNormativeExtendedOnSource,
} from "../src/sota-lints/kerml-normative-extended.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sysmlWasm = path.resolve(__dirname, "../dist/parser.wasm");

async function buildExtendedEnv(code: string, uri = "file:///workspace/ExtendedNormative.sysml") {
  const { parser } = await createWasmParser(sysmlWasm);
  registerSysmlWasmParser(parser as unknown as Parameters<typeof registerSysmlWasmParser>[0]);
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
  const tree = parser.parse(code)!;
  ws.register(uri, () => (tree ? (tree.rootNode as any) : null), code);
  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, tree);
  const db = qe.toQueryDB();
  return { parser, ws, tree, unified, qe, db, uri };
}

describe("SysML v2 / KerML 1.0 Extended Normative & INCOSE GtWR Lints (S5101-S5109)", () => {
  it("exports all 9 individual lints, kermlNormativeExtendedLints bundle, and runKermlNormativeExtendedOnSource", () => {
    assert.strictEqual(typeof checkFeatureChainingValidity, "function");
    assert.strictEqual(typeof checkFeatureModifierLegality, "function");
    assert.strictEqual(typeof checkActionControlNodes, "function");
    assert.strictEqual(typeof checkActionPayloadAndAssignment, "function");
    assert.strictEqual(typeof checkFlowDirectionAndMultiplicity, "function");
    assert.strictEqual(typeof checkVerificationVerdictAndActors, "function");
    assert.strictEqual(typeof checkMetadataTargetMetaclass, "function");
    assert.strictEqual(typeof checkIsqDimensionlessLiteral, "function");
    assert.strictEqual(typeof checkIncoseGtwrExtended, "function");
    assert.strictEqual(Object.keys(kermlNormativeExtendedLints).length, 9);
    assert.strictEqual(typeof runKermlNormativeExtendedOnSource, "function");
  });

  it("S5101: validates FeatureChaining segments and detects missing segments & cyclic chaining", async () => {
    const code = `
      package FeatureChainingSuite {
        private import ScalarValues::*;

        part def Sensor {
          attribute reading : Real;
        }
        part def Subsystem {
          part sensor : Sensor;
        }
        part def Vehicle {
          part sub : Subsystem;
          attribute validReading : Real = sub.sensor.reading;
          attribute badReading : Real = sub.sensor.nonExistentField;
        }

        // Valid recursive self-typed traversal must NOT trigger cyclic chaining
        part def LinkedNode {
          part next : LinkedNode;
          attribute val : Integer;
        }
        part head : LinkedNode {
          attribute nextNextVal : Integer = head.next.next.val;
        }

        // Cyclic 'chains' declaration must trigger S5101
        part def CycleHolder {
          part a chains b.sub;
          part b {
            part sub chains a;
          }
        }
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5101 = diags.filter((d) => d.code === SysML2ErrorCode.FEATURE_CHAINING_INVALID.code);

    assert.ok(
      s5101.some((d) => d.message.includes("nonExistentField")),
      `Expected S5101 for missing segment 'nonExistentField', got ${JSON.stringify(s5101)}`,
    );
    assert.ok(
      s5101.some((d) => d.message.includes("cyclic")),
      `Expected S5101 for cyclic chaining, got ${JSON.stringify(s5101)}`,
    );
    assert.ok(
      !s5101.some((d) => d.message.includes("validReading") || d.message.includes("head.next.next.val")),
      `Valid chains must not trigger S5101, got ${JSON.stringify(s5101)}`,
    );
  });

  it("S5102: enforces end container legality, composite vs AttributeUsage/portion, and constant/readonly assign", async () => {
    const code = `
      package ModifierLegalitySuite {
        private import ScalarValues::*;

        port def DataPort;

        connection def ValidConn {
          end part src;
          end part dst;
        }

        part def BadModifiers {
          end part illegalEnd;
          composite attribute badCompositeAttr : Real;
          composite portion part badCompositePortion;
          part validPortion portion;
          attribute normalAttr : Real = 1.0;
        }

        action def MutateConst {
          readonly attribute roVal : Integer = 10;
          constant attribute constVal : Integer = 20;
          attribute mutVal : Integer = 0;
          assign roVal := 11;
          assign constVal := 21;
          assign mutVal := 30;
        }
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5102 = diags.filter((d) => d.code === SysML2ErrorCode.FEATURE_MODIFIER_ILLEGAL.code);

    assert.ok(
      s5102.some((d) => d.message.includes("illegalEnd")),
      `Expected S5102 for end in PartDefinition`,
    );
    assert.ok(
      s5102.some((d) => d.message.includes("badCompositeAttr")),
      `Expected S5102 for composite AttributeUsage`,
    );
    assert.ok(
      s5102.some((d) => d.message.includes("badCompositePortion")),
      `Expected S5102 for composite+portion mutual exclusion`,
    );
    assert.ok(
      s5102.some((d) => d.message.includes("roVal")),
      `Expected S5102 for assign to readonly`,
    );
    assert.ok(
      s5102.some((d) => d.message.includes("constVal")),
      `Expected S5102 for assign to constant`,
    );
    assert.ok(
      !s5102.some(
        (d) => d.message.includes("ValidConn") || d.message.includes("mutVal") || d.message.includes("validPortion"),
      ),
      `Valid modifiers must not trigger S5102, got ${JSON.stringify(s5102)}`,
    );
  });

  it("S5103: validates decision/merge/fork/join successions and first/then target node kinds", async () => {
    const code = `
      package ActionControlSuite {
        private import ScalarValues::*;

        action def ValidWorkflow {
          in x : Integer;
          action stepA;
          fork f1;
          action branch1;
          action branch2;
          join j1;
          decide d1;
          action posPath;
          action negPath;
          merge m1;

          first start then stepA;
          first stepA then f1;
          first f1 then branch1;
          first f1 then branch2;
          first branch1 then j1;
          first branch2 then j1;
          first j1 then d1;
          first d1 then posPath if x > 0;
          first d1 then negPath if x <= 0;
          first posPath then m1;
          first negPath then m1;
          first m1 then done;
        }

        action def InvalidControlNodes {
          attribute notAStep : Integer = 1;
          action s1;
          action s2;
          fork badFork;
          join badJoin;
          merge badMerge;
          decide badDecide;

          first s1 then badFork;
          first badFork then s2;
          first s1 then badJoin;
          first badJoin then s2;
          first s1 then badMerge;
          first badMerge then s2;
          first s1 then badDecide;
          first badDecide then s1;
          first badDecide then s2;
          first notAStep then s1;
        }
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5103 = diags.filter((d) => d.code === SysML2ErrorCode.ACTION_CONTROL_NODE_INVALID.code);

    assert.ok(
      s5103.some((d) => d.message.includes("badFork")),
      `Expected S5103 for badFork`,
    );
    assert.ok(
      s5103.some((d) => d.message.includes("badJoin")),
      `Expected S5103 for badJoin`,
    );
    assert.ok(
      s5103.some((d) => d.message.includes("badMerge")),
      `Expected S5103 for badMerge`,
    );
    assert.ok(
      s5103.some((d) => d.message.includes("badDecide")),
      `Expected S5103 for unguarded badDecide`,
    );
    assert.ok(
      s5103.some((d) => d.message.includes("notAStep")),
      `Expected S5103 for non-occurrence target notAStep`,
    );
    assert.ok(
      !s5103.some(
        (d) =>
          d.message.includes("ValidWorkflow") ||
          d.message.includes("f1") ||
          d.message.includes("j1") ||
          d.message.includes("d1") ||
          d.message.includes("m1"),
      ),
      `ValidWorkflow control nodes must not trigger S5103, got ${JSON.stringify(s5103)}`,
    );
  });

  it("S5104: validates send/accept payload conformance and assign LHS mutability + RHS type conformance", async () => {
    const code = `
      package ActionPayloadAssignSuite {
        private import ScalarValues::*;

        item def TelemetryPacket;
        item def CommandPacket;

        port def TelemetryPort {
          out item telemetry : TelemetryPacket;
          in item cmd : CommandPacket;
        }

        part def Controller {
          port p : TelemetryPort;
          attribute count : Integer = 0;
          readonly attribute locked : Integer = 5;

          action performComms {
            item goodTlm : TelemetryPacket;
            item wrongTlm : CommandPacket;

            send goodTlm via p;
            send wrongTlm via p;
            accept cmdIn : CommandPacket via p;
            accept badIn : TelemetryPacket via p;

            assign count := 42;
            assign count := "wrong";
            assign locked := 99;
          }
        }
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5104 = diags.filter((d) => d.code === SysML2ErrorCode.ACTION_PAYLOAD_OR_TARGET_INVALID.code);

    assert.ok(
      s5104.some((d) => d.message.includes("'send'") && d.message.includes("CommandPacket")),
      `Expected S5104 for send CommandPacket to TelemetryPort out TelemetryPacket, got ${JSON.stringify(s5104)}`,
    );
    assert.ok(
      s5104.some((d) => d.message.includes("'accept'") && d.message.includes("TelemetryPacket")),
      `Expected S5104 for accept TelemetryPacket via port expecting CommandPacket, got ${JSON.stringify(s5104)}`,
    );
    assert.ok(
      s5104.some((d) => d.message.includes("count") && d.message.includes("String")),
      `Expected S5104 for assign count := "wrong", got ${JSON.stringify(s5104)}`,
    );
    assert.ok(
      s5104.some((d) => d.message.includes("locked") && d.message.includes("readonly")),
      `Expected S5104 for assign to readonly locked, got ${JSON.stringify(s5104)}`,
    );
    assert.ok(
      !s5104.some((d) => d.message.includes("goodTlm") || d.message.includes("cmdIn") || d.message.includes("42")),
      `Valid send/accept/assign must not trigger S5104, got ${JSON.stringify(s5104)}`,
    );
  });

  it("S5105: validates FlowUsage & SuccessionFlowUsage endpoint directions and multiplicity compatibility", async () => {
    const code = `
      package FlowDirectionMultSuite {
        private import ScalarValues::*;

        item def Fuel;

        part def Pump {
          out item fuelOut : Fuel[1..2];
          in item wrongIn : Fuel[1];
        }

        part def Engine {
          in item fuelIn : Fuel[1..4];
          out item wrongOut : Fuel[1];
          in item narrowIn : Fuel[1];
        }

        part def System {
          part pump : Pump;
          part engine : Engine;

          // Valid: out [1..2] -> in [1..4]
          flow of Fuel from pump.fuelOut to engine.fuelIn;

          // Invalid direction: source is 'in', target is 'out'
          flow of Fuel from pump.wrongIn to engine.wrongOut;

          // Invalid multiplicity: source [1..2] can exceed target [1]
          succession flow of Fuel from pump.fuelOut to engine.narrowIn;
        }
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5105 = diags.filter((d) => d.code === SysML2ErrorCode.FLOW_DIRECTION_MULTIPLICITY_MISMATCH.code);

    assert.ok(
      s5105.some((d) => d.message.includes("wrongIn") && d.message.includes("in")),
      `Expected S5105 for flow source wrongIn having 'in' direction, got ${JSON.stringify(s5105)}`,
    );
    assert.ok(
      s5105.some((d) => d.message.includes("wrongOut") && d.message.includes("out")),
      `Expected S5105 for flow target wrongOut having 'out' direction, got ${JSON.stringify(s5105)}`,
    );
    assert.ok(
      s5105.some((d) => d.message.includes("1..2") && d.message.includes("narrowIn")),
      `Expected S5105 for multiplicity mismatch [1..2] -> [1], got ${JSON.stringify(s5105)}`,
    );
  });

  it("S5106: validates VerificationCase VerdictKind return and actor/stakeholder classifier typing", async () => {
    const code = `
      package VerificationCaseSuite {
        private import ScalarValues::*;
        private import VerificationCases::*;

        part def Engineer;
        attribute def BadAttrType;
        action def BadActionType;
        requirement def SampleReq;

        verification def ValidVerifCase {
          subject sys : Engineer;
          actor lead : Engineer;
          stakeholder owner : Engineer;
          objective {
            verify SampleReq;
          }
          return verdict : VerdictKind = VerdictKind::pass;
        }

        verification def BadVerdictAndActors {
          actor badActor : BadAttrType;
          stakeholder badStakeholder : BadActionType;
          objective {
            verify SampleReq;
          }
          return score : Integer = 100;
        }

        verification badUsageVerif {
          objective {
            verify SampleReq;
          }
          return status : String = "ok";
        }
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5106 = diags.filter((d) => d.code === SysML2ErrorCode.VERIFICATION_VERDICT_TYPE_MISMATCH.code);

    assert.ok(
      s5106.some((d) => d.message.includes("BadVerdictAndActors") && d.message.includes("Integer")),
      `Expected S5106 for non-VerdictKind Integer return, got ${JSON.stringify(s5106)}`,
    );
    assert.ok(
      s5106.some((d) => d.message.includes("badUsageVerif") && d.message.includes("String")),
      `Expected S5106 for non-VerdictKind String return on usage, got ${JSON.stringify(s5106)}`,
    );
    assert.ok(
      s5106.some((d) => d.message.includes("badActor") && d.message.includes("BadAttrType")),
      `Expected S5106 for actor typed by AttributeDefinition, got ${JSON.stringify(s5106)}`,
    );
    assert.ok(
      s5106.some((d) => d.message.includes("badStakeholder") && d.message.includes("BadActionType")),
      `Expected S5106 for stakeholder typed by ActionDefinition, got ${JSON.stringify(s5106)}`,
    );
    assert.ok(
      !s5106.some((d) => d.message.includes("ValidVerifCase")),
      `ValidVerifCase must not trigger S5106, got ${JSON.stringify(s5106)}`,
    );
  });

  it("S5107: validates MetadataDefinition annotatedElement target metaclass compatibility", async () => {
    const code = `
      package MetadataMetaclassSuite {
        private import ScalarValues::*;

        metadata def PartOnlyMeta {
          :>> annotatedElement : PartUsage;
        }

        metadata def ReqDefMeta {
          ref :>> annotatedElement : RequirementDefinition;
        }

        part def System {
          part wheel {
            @PartOnlyMeta;
          }
          attribute mass : Real {
            @PartOnlyMeta;
          }
          #PartOnlyMeta attribute wrongHashAttr : Real;
        }

        requirement def GoodReq {
          @ReqDefMeta;
        }

        part def WrongDefForReqMeta {
          @ReqDefMeta;
        }

        part targetWheel;
        attribute targetAttr : Real;
        metadata PartOnlyMeta about targetAttr;
        metadata PartOnlyMeta about targetWheel;
      }
    `;

    const { db } = await buildExtendedEnv(code);
    const diags = runKermlNormativeExtendedChecks(db);
    const s5107 = diags.filter((d) => d.code === SysML2ErrorCode.METADATA_TARGET_METACLASS_MISMATCH.code);

    assert.ok(
      s5107.some((d) => d.message.includes("mass") && d.message.includes("AttributeUsage")),
      `Expected S5107 for @PartOnlyMeta on AttributeUsage mass, got ${JSON.stringify(s5107)}`,
    );
    assert.ok(
      s5107.some((d) => d.message.includes("wrongHashAttr") && d.message.includes("AttributeUsage")),
      `Expected S5107 for #PartOnlyMeta on wrongHashAttr, got ${JSON.stringify(s5107)}`,
    );
    assert.ok(
      s5107.some((d) => d.message.includes("WrongDefForReqMeta") && d.message.includes("PartDefinition")),
      `Expected S5107 for @ReqDefMeta on PartDefinition, got ${JSON.stringify(s5107)}`,
    );
    assert.ok(
      s5107.some((d) => d.message.includes("targetAttr") && d.message.includes("AttributeUsage")),
      `Expected S5107 for metadata PartOnlyMeta about targetAttr, got ${JSON.stringify(s5107)}`,
    );
    assert.ok(
      !s5107.some(
        (d) => d.message.includes("'wheel'") || d.message.includes("'GoodReq'") || d.message.includes("'targetWheel'"),
      ),
      `Matching metaclass targets must not trigger S5107, got ${JSON.stringify(s5107)}`,
    );
  });

  it("S5108: flags bare non-zero dimensionless numeric literals on ISQ::*Value attributes while permitting units & zero", async () => {
    const code = `
      package IsqDimensionlessSuite {
        private import ISQ::*;
        private import SI::*;

        part def Rocket {
          attribute goodLength : ISQ::LengthValue = 5 [SI::m];
          attribute zeroLength : ISQ::LengthValue = 0.0;
          attribute bareLength : ISQ::LengthValue = 5;
          attribute bareMass : ISQ::MassValue = 12.5;
          attribute bareNegForce : ISQ::ForceValue = -3.0;
          attribute dimensionlessRatio : ISQ::DimensionlessValue = 0.75;
        }
      }
    `;

    const diags = runKermlNormativeExtendedOnSource(code);
    const s5108 = diags.filter((d) => d.code === SysML2ErrorCode.ISQ_DIMENSIONLESS_LITERAL.code);

    assert.ok(
      s5108.some((d) => d.message.includes("bareLength")),
      `Expected S5108 on bareLength = 5`,
    );
    assert.ok(
      s5108.some((d) => d.message.includes("bareMass")),
      `Expected S5108 on bareMass = 12.5`,
    );
    assert.ok(
      s5108.some((d) => d.message.includes("bareNegForce")),
      `Expected S5108 on bareNegForce = -3.0`,
    );
    assert.ok(
      !s5108.some(
        (d) =>
          d.message.includes("goodLength") ||
          d.message.includes("zeroLength") ||
          d.message.includes("dimensionlessRatio"),
      ),
      `Unit-annotated, zero, and dimensionless attributes must not trigger S5108, got ${JSON.stringify(s5108)}`,
    );
  });

  it("S5109: detects INCOSE GtWR anti-patterns in requirement docs with zero false positives on clean requirements", async () => {
    const code = `
      package IncoseGtwrExtendedSuite {
        requirement def CleanReq {
          doc /* The FlightComputer shall compute guidance commands within 20 ms during ascent. */
        }

        requirement def CleanRangeReq {
          doc /* The PropulsionSystem shall maintain chamber pressure between 10 and 12 MPa with 2 redundant sensors. */
        }

        requirement def PassiveReq {
          doc /* The telemetry packet shall be transmitted every 100 ms. */
        }

        requirement def VagueReq {
          doc /* The GroundStation shall provide sufficient and user-friendly telemetry displays, etc. */
        }

        requirement def CompoundReq {
          doc /* The Controller shall read the IMU at 100 Hz and shall log faults within 5 ms. */
        }

        requirement def EscapeReq {
          doc /* The Avionics shall enter safe mode within 50 ms if possible. */
        }

        requirement def MissingUnitReq {
          doc /* The Lander shall weigh less than 15000 before descent. */
        }
      }
    `;

    const diags = runKermlNormativeExtendedOnSource(code);
    const s5109 = diags.filter((d) => d.code === SysML2ErrorCode.INCOSE_GTWR_EXTENDED.code);

    assert.ok(
      s5109.some((d) => d.message.includes("PassiveReq") && d.message.includes("passive voice")),
      `Expected S5109 passive voice on PassiveReq, got ${JSON.stringify(s5109)}`,
    );
    assert.ok(
      s5109.some((d) => d.message.includes("VagueReq") && d.message.includes("vague")),
      `Expected S5109 vague quantifier on VagueReq, got ${JSON.stringify(s5109)}`,
    );
    assert.ok(
      s5109.some((d) => d.message.includes("CompoundReq") && d.message.includes("compound")),
      `Expected S5109 compound requirement on CompoundReq, got ${JSON.stringify(s5109)}`,
    );
    assert.ok(
      s5109.some((d) => d.message.includes("EscapeReq") && d.message.includes("escape clause")),
      `Expected S5109 escape clause on EscapeReq, got ${JSON.stringify(s5109)}`,
    );
    assert.ok(
      s5109.some((d) => d.message.includes("MissingUnitReq") && d.message.includes("unit")),
      `Expected S5109 missing unit on MissingUnitReq, got ${JSON.stringify(s5109)}`,
    );
    assert.ok(
      !s5109.some((d) => d.message.includes("CleanReq") || d.message.includes("CleanRangeReq")),
      `Clean requirements must not trigger S5109, got ${JSON.stringify(s5109)}`,
    );
  });

  it("produces zero false positives on a valid multi-package Apollo-style SysML v2 system model", () => {
    const apolloStyle = `
      package ApolloGuidance {
        private import ScalarValues::*;
        private import ISQ::*;
        private import SI::*;
        private import VerificationCases::*;

        item def TelemetryFrame;
        item def GuidanceCommand;

        port def BusPort {
          out item telemetry : TelemetryFrame[1..2];
          in item command : GuidanceCommand[1];
        }

        part def FlightComputer {
          attribute clockRate : ISQ::FrequencyValue = 1.024 [Hz];
          attribute zeroBias : ISQ::AccelerationValue = 0.0;
          port bus : BusPort;
          attribute modeCounter : Integer = 0;

          action runCycle {
            item tlm : TelemetryFrame;
            send tlm via bus;
            accept cmd : GuidanceCommand via bus;
            assign modeCounter := modeCounter + 1;
          }
        }

        part def GuidanceSubsystem {
          part agc : FlightComputer;
          attribute agcFreq : Real = agc.clockRate;
        }

        part def CrewMember;

        requirement def GuidanceLatencyReq {
          doc /* The FlightComputer shall compute steering commands within 20 ms during powered descent. */
          subject computer : FlightComputer;
          require constraint { true }
        }

        verification def VerifyGuidanceLatency {
          subject computer : FlightComputer;
          actor astronaut : CrewMember;
          stakeholder missionDirector : CrewMember;
          objective {
            verify GuidanceLatencyReq;
          }
          return verdict : VerdictKind = VerdictKind::pass;
        }
      }
    `;

    const diags = runKermlNormativeExtendedOnSource(apolloStyle);
    assert.deepStrictEqual(
      diags,
      [],
      `Valid Apollo-style SysML v2 model must emit 0 S5101-S5109 diagnostics, got: ${JSON.stringify(diags)}`,
    );
  });
});
