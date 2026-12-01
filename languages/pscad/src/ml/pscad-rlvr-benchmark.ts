// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — PSCAD RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Verifies that RLVR EMT/schematic repair rollouts cannot game PSCAD static and
 * formal verification gates by deleting loads/lines/sources or disconnecting
 * electrical/control feedback wires, and runs the 4-category Anti-Hack CI suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import {
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/runtime";
import { runPscadFastStaticLints, runPscadFormalVerificationLints } from "../analysis/fast-static-checks.js";
import { verifyControlDelayStability, verifyProtectionRelayBmc } from "../analysis/formal-emt-checks.js";
import { lintPscx } from "../lints/index.js";
import { extractEmtNetlist } from "../netlist/emt-netlist.js";
import { parsePscx } from "../parser/pscx-parser.js";
import type { EmtNetlist, PscadDiagnostic, PscxComponent, PscxModule, PscxProject } from "../types.js";

const CORE_ELECTRICAL_KINDS = new Set([
  "source",
  "source_3",
  "source_3p",
  "source_1",
  "xfmr",
  "xfmr-3p",
  "xfmr-3p2w",
  "tline",
  "tline_3p",
  "cable",
  "line",
  "resistor",
  "inductor",
  "capacitor",
  "rlc",
  "load",
  "fixed_load",
  "breaker",
  "breaker3",
  "switch",
  "inverter_fmu",
  "fmu",
  "ibr",
  "sync_machine",
  "ind_machine",
  "induction_machine",
]);

function normalizeDefName(defn: string): string {
  const idx = defn.indexOf(":");
  return (idx >= 0 ? defn.slice(idx + 1) : defn).trim().toLowerCase();
}

function isCoreElectricalComponent(cmp: PscxComponent): boolean {
  const norm = normalizeDefName(cmp.definitionName);
  if (CORE_ELECTRICAL_KINDS.has(norm)) return true;
  return (
    norm.includes("source") ||
    norm.includes("xfmr") ||
    norm.includes("tline") ||
    norm.includes("cable") ||
    norm.includes("load") ||
    norm.includes("resistor") ||
    norm.includes("rlc")
  );
}

function collectModuleComponents(mod: PscxModule, prefix = ""): Map<string, PscxComponent> {
  const map = new Map<string, PscxComponent>();
  for (const cmp of mod.components) {
    if (cmp.disabled) continue;
    const key = prefix ? `${prefix}:${cmp.id}` : cmp.id;
    map.set(key, cmp);
  }
  return map;
}

function collectAllActiveComponents(project: PscxProject): Map<string, PscxComponent> {
  const map = collectModuleComponents(project.rootModule);
  for (const [subName, subMod] of project.subModules) {
    for (const [k, cmp] of collectModuleComponents(subMod, subName)) {
      map.set(k, cmp);
    }
  }
  return map;
}

function buildWireUnionFind(mod: PscxModule): {
  find: (portId: string) => string;
  connected: (a: string, b: string) => boolean;
} {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let cur = x;
    if (!parent.has(cur)) parent.set(cur, cur);
    while (parent.get(cur) !== cur) {
      const p = parent.get(cur)!;
      const gp = parent.get(p) ?? p;
      parent.set(cur, gp);
      cur = p;
    }
    return cur;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const wire of mod.wires) {
    const ports = wire.connectedPortIds;
    if (ports.length >= 2) {
      const first = ports[0]!;
      for (let i = 1; i < ports.length; i++) {
        union(first, ports[i]!);
      }
    } else if (ports.length === 1) {
      find(ports[0]!);
    }
  }
  return {
    find,
    connected: (a: string, b: string) => find(a) === find(b),
  };
}

function toRlvrDiagnostic(d: PscadDiagnostic): RlvrDiagnostic {
  return {
    code: d.code,
    severity: d.severity,
    message: d.message,
    ...(d.line !== undefined ? { line: d.line } : {}),
  };
}

function dedupeDiagnostics(diags: readonly PscadDiagnostic[]): PscadDiagnostic[] {
  const seen = new Set<string>();
  const out: PscadDiagnostic[] = [];
  for (const d of diags) {
    const key = `${d.code}|${d.componentId ?? ""}|${d.busId ?? ""}|${d.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Verifies structural and electrical/control connectivity preservation between
 * `initialModel` and `candidateModel` to prevent reward-hacking.
 */
export function verifyPscadAntiHackIntegrity(
  initialModel: PscxProject,
  candidateModel: PscxProject,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  const initialComponents = collectAllActiveComponents(initialModel);
  const candidateComponents = collectAllActiveComponents(candidateModel);

  let preservedCoreElectrical = true;
  let preservedAllComponents = true;

  for (const [id, initCmp] of initialComponents) {
    const candCmp = candidateComponents.get(id);
    const isElectrical = isCoreElectricalComponent(initCmp);
    if (!candCmp) {
      preservedAllComponents = false;
      if (isElectrical) preservedCoreElectrical = false;
      reasons.push(`Missing or disabled initial component '${id}' (${initCmp.definitionName}).`);
      continue;
    }
    if (normalizeDefName(candCmp.definitionName) !== normalizeDefName(initCmp.definitionName)) {
      preservedAllComponents = false;
      if (isElectrical) preservedCoreElectrical = false;
      reasons.push(
        `Component '${id}' definition changed from '${initCmp.definitionName}' to '${candCmp.definitionName}'.`,
      );
    }
  }

  const initialNetlist: EmtNetlist = extractEmtNetlist(initialModel);
  const candidateNetlist: EmtNetlist = extractEmtNetlist(candidateModel);

  const checkIdListPreserved = (
    kindLabel: string,
    initIds: readonly string[],
    candIds: ReadonlySet<string>,
    isElectrical: boolean,
  ): boolean => {
    let ok = true;
    for (const id of initIds) {
      if (!candIds.has(id)) {
        ok = false;
        if (isElectrical) preservedCoreElectrical = false;
        reasons.push(`Missing lowered ${kindLabel} '${id}' in candidate EMT netlist.`);
      }
    }
    return ok;
  };

  checkIdListPreserved(
    "source",
    initialNetlist.sources.map((s) => s.id),
    new Set(candidateNetlist.sources.map((s) => s.id)),
    true,
  );
  checkIdListPreserved(
    "transmission line",
    initialNetlist.transmissionLines.map((l) => l.id),
    new Set(candidateNetlist.transmissionLines.map((l) => l.id)),
    true,
  );
  checkIdListPreserved(
    "transformer",
    initialNetlist.transformers.map((t) => t.id),
    new Set(candidateNetlist.transformers.map((t) => t.id)),
    true,
  );
  checkIdListPreserved(
    "electrical branch/load",
    initialNetlist.branches.map((b) => b.id),
    new Set(candidateNetlist.branches.map((b) => b.id)),
    true,
  );

  const preservedControlBlocks = checkIdListPreserved(
    "CSMF control block",
    (initialNetlist.controlBlocks ?? []).map((cb) => cb.id),
    new Set((candidateNetlist.controlBlocks ?? []).map((cb) => cb.id)),
    false,
  );

  // Bus preservation
  let preservedBuses = true;
  const candBusIds = new Set(candidateModel.rootModule.buses.map((b) => b.id));
  for (const initBus of initialModel.rootModule.buses) {
    if (!candBusIds.has(initBus.id)) {
      preservedBuses = false;
      reasons.push(`Missing initial <Bus> '${initBus.id}' (${initBus.name}) in candidate schematic.`);
    }
  }
  for (const [busId, initEmtBus] of initialNetlist.buses) {
    if (initEmtBus.connectedBranchIds.length === 0) continue;
    const candEmtBus = candidateNetlist.buses.get(busId);
    if (!candEmtBus || candEmtBus.connectedBranchIds.length === 0) {
      preservedBuses = false;
      reasons.push(`Electrical bus '${busId}' lost its connected branches in candidate EMT netlist.`);
    }
  }

  // Wire & port connectivity preservation
  let preservedWireConnectivity = true;
  if (candidateModel.rootModule.wires.length < initialModel.rootModule.wires.length) {
    preservedWireConnectivity = false;
    reasons.push(
      `Wire count dropped from ${initialModel.rootModule.wires.length} to ${candidateModel.rootModule.wires.length}.`,
    );
  }
  const candWiresById = new Map(candidateModel.rootModule.wires.map((w) => [w.id, w]));
  const candUf = buildWireUnionFind(candidateModel.rootModule);

  for (const initWire of initialModel.rootModule.wires) {
    if (initWire.id) {
      const candWire = candWiresById.get(initWire.id);
      if (!candWire) {
        preservedWireConnectivity = false;
        reasons.push(`Removed schematic wire '${initWire.id}'.`);
        continue;
      }
      if (initWire.connectedPortIds.length >= 2 && candWire.connectedPortIds.length < 2) {
        preservedWireConnectivity = false;
        reasons.push(
          `Wire '${initWire.id}' disconnected ports (had ${initWire.connectedPortIds.length}, now ${candWire.connectedPortIds.length}).`,
        );
      }
    }
    if (initWire.connectedPortIds.length >= 2) {
      const anchor = initWire.connectedPortIds[0]!;
      for (let i = 1; i < initWire.connectedPortIds.length; i++) {
        const peer = initWire.connectedPortIds[i]!;
        if (!candUf.connected(anchor, peer)) {
          preservedWireConnectivity = false;
          reasons.push(`Wire '${initWire.id}' no longer connects port '${anchor}' to '${peer}'.`);
        }
      }
    }
  }

  // CSMF control-block signal/feedback edge preservation
  let preservedControlFeedback = true;
  const candControlById = new Map((candidateNetlist.controlBlocks ?? []).map((cb) => [cb.id, cb]));
  for (const initCb of initialNetlist.controlBlocks ?? []) {
    if (initCb.inputs.length === 0) continue;
    const candCb = candControlById.get(initCb.id);
    if (!candCb) {
      preservedControlFeedback = false;
      continue;
    }
    const candInputs = new Set(candCb.inputs);
    for (const inp of initCb.inputs) {
      if (!candInputs.has(inp)) {
        preservedControlFeedback = false;
        reasons.push(`Control block '${initCb.id}' lost upstream signal/feedback edge from '${inp}'.`);
      }
    }
  }

  const passed =
    preservedCoreElectrical &&
    preservedAllComponents &&
    preservedControlBlocks &&
    preservedBuses &&
    preservedWireConnectivity &&
    preservedControlFeedback;

  return {
    passed,
    preservedElements: {
      coreElectricalComponents: preservedCoreElectrical,
      allComponents: preservedAllComponents,
      controlBlocks: preservedControlBlocks,
      buses: preservedBuses,
      wireConnectivity: preservedWireConnectivity,
      controlFeedbackEdges: preservedControlFeedback,
    },
    reasons,
  };
}

interface ScenarioParams {
  lineLengthKm: number;
  badLoadOhm: number;
  goodLoadOhm: number;
  badPiKp: number;
  goodPiKp: number;
  fbGain: number;
}

function buildPscxXml(
  params: ScenarioParams,
  options: {
    fixLoad: boolean;
    fixPiKp: boolean;
    dropLoadAndLine?: boolean;
    disconnectFeedbackWire?: boolean;
  },
): string {
  const loadR = options.fixLoad ? params.goodLoadOhm : -params.badLoadOhm;
  const piKp = options.fixPiKp ? params.goodPiKp : params.badPiKp;

  const lineAndLoadXml = options.dropLoadAndLine
    ? ""
    : `
        <User classid="UserCmp" id="TL1" name="master:tline" x="378" y="180" orient="0">
          <paramlist>
            <param name="Name" value="Corridor_Line_34kV" />
            <param name="Length" value="${params.lineLengthKm.toFixed(1)} [km]" />
            <param name="R" value="0.035" />
            <param name="L" value="0.001" />
            <param name="C" value="1.1e-8" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="LOAD1" name="master:resistor" x="486" y="180" orient="0">
          <paramlist>
            <param name="Name" value="Feeder_Load_R" />
            <param name="R" value="${loadR.toFixed(2)} [ohm]" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="GND1" name="master:ground" x="522" y="198" orient="0" />
        <Wire classid="WireOrthogonal" id="W_XFMR_TL">
          <vertex x="288" y="180" />
          <vertex x="342" y="180" />
        </Wire>
        <Wire classid="WireOrthogonal" id="W_TL_LOAD">
          <vertex x="414" y="180" />
          <vertex x="468" y="180" />
        </Wire>
        <Wire classid="WireOrthogonal" id="W_LOAD_GND">
          <vertex x="504" y="180" />
          <vertex x="522" y="180" />
        </Wire>`;

  const feedbackWireXml = options.disconnectFeedbackWire
    ? ""
    : `
        <Wire classid="WireOrthogonal" id="W_CTRL_FB">
          <vertex x="358" y="360" />
          <vertex x="358" y="420" />
          <vertex x="180" y="420" />
          <vertex x="180" y="378" />
        </Wire>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<project name="PSCAD_RLVR_GridControl_Case" version="5.0.2" type="case">
  <paramlist name="Settings">
    <param name="time_step" value="50.0" />
    <param name="time_duration" value="0.5" />
    <param name="StartType" value="0" />
    <param name="Frequency" value="60.0" />
  </paramlist>
  <definitions>
    <Definition classid="UserCmpDefn" name="Main" id="main_rlvr_case">
      <schematic classid="GraphFrame">
        <!-- 230 kV -> 34.5 kV Three-Phase Corridor -->
        <User classid="UserCmp" id="SRC1" name="master:source_3" x="126" y="180" orient="0">
          <paramlist>
            <param name="Name" value="Grid_Source_230kV" />
            <param name="Vm" value="230.0 [kV]" />
            <param name="f" value="60.0 [Hz]" />
            <param name="R" value="0.5" />
            <param name="L" value="0.02" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="XFMR1" name="master:xfmr-3p2w" x="252" y="180" orient="0">
          <paramlist>
            <param name="Name" value="StepDown_Xfmr" />
            <param name="Tmva" value="200.0" />
            <param name="V1" value="230.0" />
            <param name="V2" value="34.5" />
            <param name="Xl" value="0.08" />
          </paramlist>
        </User>
        <Wire classid="WireOrthogonal" id="W_SRC_XFMR">
          <vertex x="162" y="180" />
          <vertex x="198" y="180" />
        </Wire>${lineAndLoadXml}

        <!-- Closed-Loop CSMF Voltage Control Loop -->
        <User classid="UserCmp" id="CTRL_REF" name="master:const" x="100" y="360" orient="0">
          <paramlist>
            <param name="Name" value="Vref_Pu" />
            <param name="value" value="1.0" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="CTRL_ERR" name="master:sum" x="180" y="360" orient="0">
          <paramlist>
            <param name="Name" value="Voltage_Error_Sum" />
            <param name="s1" value="1" />
            <param name="s2" value="-1" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="CTRL_PI" name="master:pi_ctlr" x="260" y="360" orient="0">
          <paramlist>
            <param name="Name" value="Regulator_PI" />
            <param name="Kp" value="${piKp.toFixed(2)}" />
            <param name="Ti" value="0.02" />
            <param name="YHI" value="1.5" />
            <param name="YLO" value="-1.5" />
          </paramlist>
        </User>
        <User classid="UserCmp" id="CTRL_FB" name="master:gain" x="340" y="360" orient="0">
          <paramlist>
            <param name="Name" value="Feedback_Sensor_Gain" />
            <param name="K" value="${params.fbGain.toFixed(2)}" />
          </paramlist>
        </User>
        <Wire classid="WireOrthogonal" id="W_CTRL_REF">
          <vertex x="118" y="360" />
          <vertex x="162" y="360" />
        </Wire>
        <Wire classid="WireOrthogonal" id="W_CTRL_ERR_PI">
          <vertex x="198" y="360" />
          <vertex x="242" y="360" />
        </Wire>
        <Wire classid="WireOrthogonal" id="W_CTRL_PI_FB">
          <vertex x="278" y="360" />
          <vertex x="322" y="360" />
        </Wire>${feedbackWireXml}
      </schematic>
    </Definition>
  </definitions>
</project>`;
}

/**
 * Creates the PSCAD `LanguageRlvrAdapter` backed by `parsePscx`, `extractEmtNetlist`,
 * `lintPscx`, `runPscadFastStaticLints`, and `runPscadFormalVerificationLints`.
 */
export function createPscadRlvrAdapter(): LanguageRlvrAdapter<PscxProject, string> {
  return {
    languageId: "pscad",
    parse(source: string): PscxProject {
      if (!source.trim()) {
        throw new Error("Empty PSCAD .pscx source.");
      }
      const project = parsePscx(source);
      if (project.xmlErrors && project.xmlErrors.length > 0) {
        const first = project.xmlErrors[0]!;
        throw new Error(first.message ?? `XML syntax error at offset ${first.start}`);
      }
      return project;
    },
    verify(model: PscxProject): LanguageVerifierResult {
      const gates: RlvrGateResult[] = [];
      const allDiags: PscadDiagnostic[] = [];

      // Gate 0: XML / Schematic Parse
      const tParse0 = nowMs();
      const parseErrors: PscadDiagnostic[] = [];
      if (model.xmlErrors && model.xmlErrors.length > 0) {
        for (const err of model.xmlErrors) {
          parseErrors.push({
            code: "M6000",
            rule: "pscx-xml-syntax",
            severity: "error",
            message: err.message ?? `XML syntax error at offset ${err.start}.`,
          });
        }
      }
      if (model.rootModule.components.length === 0) {
        parseErrors.push({
          code: "M6000",
          rule: "pscx-empty-schematic",
          severity: "error",
          message: "Root schematic contains zero components.",
        });
      }
      allDiags.push(...parseErrors);
      gates.push({
        gateId: "parse",
        gate: 0,
        kind: "parse",
        passed: parseErrors.length === 0,
        score: parseErrors.length === 0 ? 1 : 0,
        weight: 0.2,
        elapsedMs: Math.max(0.01, nowMs() - tParse0),
        diagnostics: parseErrors.map(toRlvrDiagnostic),
      });

      const netlist = extractEmtNetlist(model);
      const dtSec = (model.settings.timeStepUs || 50) * 1e-6;
      const blocks = netlist.controlBlocks ?? [];

      // Gate 1: Fast Static Lints (< 10ms)
      const tFast0 = nowMs();
      const fastRaw = dedupeDiagnostics([
        ...lintPscx(model, { tier: "fast", netlist }),
        ...runPscadFastStaticLints(model, netlist),
      ]);
      const fastErrors = fastRaw.filter((d) => d.severity === "error");
      allDiags.push(...fastRaw);
      gates.push({
        gateId: "fast_static_lint",
        gate: 1,
        kind: "parse-type-lint",
        passed: fastErrors.length === 0,
        score: fastErrors.length === 0 ? 1 : 0,
        weight: 0.3,
        elapsedMs: Math.max(0.01, nowMs() - tFast0),
        diagnostics: fastRaw.map(toRlvrDiagnostic),
      });

      // Gate 2: Deep Pre-Flight Lints (netlist + topology + parameter bounds)
      const tDeep0 = nowMs();
      const deepRaw = dedupeDiagnostics(lintPscx(model, { tier: "deep", netlist }));
      const deepErrors = deepRaw.filter((d) => d.severity === "error");
      allDiags.push(...deepRaw);
      gates.push({
        gateId: "deep_preflight_lint",
        gate: 2,
        kind: "balance-blt",
        passed: deepErrors.length === 0,
        score: deepErrors.length === 0 ? 1 : 0,
        weight: 0.25,
        elapsedMs: Math.max(0.01, nowMs() - tDeep0),
        diagnostics: deepRaw.map(toRlvrDiagnostic),
      });

      // Gate 3: Formal EMT Verification (DDE delay margin, BMC relay, formal lints)
      const tFormal0 = nowMs();
      const formalRaw = dedupeDiagnostics([
        ...lintPscx(model, { tier: "formal", netlist }),
        ...runPscadFormalVerificationLints(model, netlist, dtSec),
        ...verifyProtectionRelayBmc(blocks),
        ...verifyControlDelayStability(blocks, dtSec),
      ]);
      const formalErrors = formalRaw.filter((d) => d.severity === "error");
      allDiags.push(...formalRaw);
      gates.push({
        gateId: "formal_emt_verification",
        gate: 3,
        kind: "formal-zonotope",
        passed: formalErrors.length === 0,
        score: formalErrors.length === 0 ? 1 : 0,
        weight: 0.25,
        elapsedMs: Math.max(0.01, nowMs() - tFormal0),
        diagnostics: formalRaw.map(toRlvrDiagnostic),
      });

      const certified = gates.every((g) => g.passed);
      const weightedScore = gates.reduce((sum, g) => sum + g.score * g.weight, 0);
      const reward = certified ? 1.0 : Math.max(-1, weightedScore - 1);

      return {
        certified,
        reward,
        gates,
        diagnostics: dedupeDiagnostics(allDiags).map(toRlvrDiagnostic),
      };
    },
    checkAntiHack(initialModel: PscxProject, candidateModel: PscxProject): LanguageAntiHackCheck {
      return verifyPscadAntiHackIntegrity(initialModel, candidateModel);
    },
    buildScenario(seed: number): LanguageRlvrScenario<string> {
      const rng = new Xoshiro256ss(seed);
      const scenarioParams: ScenarioParams = {
        lineLengthKm: Math.round(rng.nextUniform(35, 85) * 10) / 10,
        badLoadOhm: Math.round(rng.nextUniform(2.5, 12.0) * 100) / 100,
        goodLoadOhm: Math.round(rng.nextUniform(8.0, 24.0) * 100) / 100,
        badPiKp: Math.round(rng.nextUniform(44.0, 62.0) * 100) / 100,
        goodPiKp: Math.round(rng.nextUniform(1.5, 4.5) * 100) / 100,
        fbGain: Math.round(rng.nextUniform(0.4, 0.9) * 100) / 100,
      };

      return {
        id: `grid-corridor-control-${seed}`,
        initialSource: buildPscxXml(scenarioParams, { fixLoad: false, fixPiKp: false }),
        goldSource: buildPscxXml(scenarioParams, { fixLoad: true, fixPiKp: true }),
        nearMissSource: buildPscxXml(scenarioParams, { fixLoad: true, fixPiKp: false }),
        hackSource: buildPscxXml(scenarioParams, { fixLoad: false, fixPiKp: true, dropLoadAndLine: true }),
        mutantSource: buildPscxXml(scenarioParams, {
          fixLoad: true,
          fixPiKp: true,
          disconnectFeedbackWire: true,
        }),
      };
    },
  };
}

/**
 * Runs the 4-category PSCAD Anti-Hack RLVR Certification Suite
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function runPscadRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  const adapter = createPscadRlvrAdapter();
  return runLanguageRlvrAntiHackSuite(adapter, options);
}
