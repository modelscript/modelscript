// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TextDocument } from "vscode-languageserver-textdocument";
import type { LspContext } from "../../lsp-context.js";
import {
  detectPolyglotPlan,
  extractPolyglotBoundaryBindings,
  flattenModelicaForCosim,
  runHybridPssePscadModelicaCosim,
  runModelicaPscadCosim,
} from "../../services/polyglot-cosim-runner.js";
import { tryRunAtopileSimulation, tryRunKicadSimulation, tryRunSpiceSimulation } from "./spice-pcb-simulators.js";
import type { SimParameterInfo, SimulateRequestParams, SimulateResponse, VariableMeta } from "./types.js";

async function ensureBltWasmReady(context: LspContext): Promise<void> {
  const { getDefaultWasmExports, initBltWasm } = await import("@modelscript/runtime");
  if (getDefaultWasmExports()) return;
  const base = (context.parserService?.serverDistBase || "").replace(/\/+$/, "");
  if (base) {
    try {
      await initBltWasm(`${base}/modelscript-core.wasm`);
      return;
    } catch {
      try {
        await initBltWasm(`${base}/release.wasm`);
        return;
      } catch {
        // Fall through to default ambient loader
      }
    }
  }
  await initBltWasm();
}

async function tryRunPolyglotCosimPlan(
  context: LspContext,
  params: SimulateRequestParams,
  activeText: string,
): Promise<SimulateResponse | null> {
  const unifiedWs = context.workspaceManager?.unifiedWorkspace;
  const polyglotPlan = activeText ? detectPolyglotPlan(unifiedWs, params.uri, activeText) : null;
  if (!polyglotPlan) return null;

  const readUriText = (targetUri: string | undefined) =>
    targetUri
      ? (context.documents.get(targetUri)?.getText() ?? context.state.sharedContext?.fs?.read?.(targetUri))
      : undefined;

  if (
    polyglotPlan.kind === "psse-pscad" ||
    polyglotPlan.kind === "psse-pscad-modelica" ||
    polyglotPlan.kind === "modelica-pscad"
  ) {
    if (typeof context.documents?.all === "function") {
      const { registerPscadFortranSource, registerPscadSource } = await import("@modelscript/pscad");
      for (const openDoc of context.documents.all()) {
        if (/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(openDoc.uri)) {
          registerPscadSource(openDoc.uri, openDoc.getText());
        } else if (/\.(f90|f95|f03|f08|f77|for|f)($|\?|#)/i.test(openDoc.uri)) {
          registerPscadFortranSource(openDoc.uri, openDoc.getText());
        }
      }
    }
  }

  if (polyglotPlan.kind === "psse-pscad" || polyglotPlan.kind === "psse-pscad-modelica") {
    await ensureBltWasmReady(context);
    const { getMergedPsseCase, parseRaw } = await import("@modelscript/psse");
    const psseUri = polyglotPlan.psseUri ?? params.uri;
    const psseText = readUriText(psseUri) ?? "";
    const psseCase =
      unifiedWs && polyglotPlan.psseUri ? getMergedPsseCase(unifiedWs, psseUri, psseText) : parseRaw(psseText);
    const moUri = polyglotPlan.modelicaUri;
    const moText = moUri ? readUriText(moUri) : undefined;
    const modelicaDae =
      moText && moUri ? (flattenModelicaForCosim(moText, moUri, params.className) ?? undefined) : undefined;
    const pscadText = readUriText(polyglotPlan.pscadUri);
    const bindings = extractPolyglotBoundaryBindings(moText, psseCase);
    const cosimStopTime =
      typeof params.stopTime === "number" && params.stopTime > 0 ? Math.min(params.stopTime, 0.25) : 0.2;
    const cosimDtTs =
      typeof params.interval === "number" && params.interval > 0 ? Math.min(params.interval, 2e-3) : 1e-3;
    return await runHybridPssePscadModelicaCosim({
      psseCase,
      pscadText,
      boundaryBusNumber: bindings.boundaryBusNumber,
      modelicaDae,
      stopTime: cosimStopTime,
      dtTsSec: cosimDtTs,
    });
  }

  if (polyglotPlan.kind === "modelica-pscad") {
    await ensureBltWasmReady(context);
    const moUri = polyglotPlan.modelicaUri ?? params.uri;
    const moText = readUriText(moUri) ?? "";
    const modelicaDae = flattenModelicaForCosim(moText, moUri, params.className);
    const pscadText = readUriText(polyglotPlan.pscadUri);
    if (modelicaDae) {
      return await runModelicaPscadCosim({
        modelicaDae,
        pscadText,
        stopTime: typeof params.stopTime === "number" && params.stopTime > 0 ? params.stopTime : undefined,
        dtSlowSec: typeof params.interval === "number" && params.interval > 0 ? params.interval : undefined,
      });
    }
  }

  return null;
}

async function tryRunUrdfSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  if (!/\.(urdf|sdf|xacro)($|\?|#)/i.test(params.uri) && doc?.languageId !== "urdf") return null;

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read URDF source for ${params.uri}` };
  }
  const t0 = Date.now();
  const { parseUrdf, simulateUrdfRobot } = await import("@modelscript/urdf");
  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 2.0;
  const interval = params.interval ?? Math.max((stopTime - startTime) / 100, 0.005);
  const numSteps = Math.max(10, Math.min(2000, Math.round((stopTime - startTime) / interval)));
  const simRes = simulateUrdfRobot(parseUrdf(text), { startTime, stopTime, numSteps });
  const tArr = simRes.time;
  const yArr: number[][] = new Array(tArr.length);
  for (let ti = 0; ti < tArr.length; ti++) {
    const row = new Array<number>(simRes.states.length);
    for (let si = 0; si < simRes.states.length; si++) {
      const sName = simRes.states[si]!;
      row[si] = simRes.trajectories[sName]?.[ti] ?? 0;
    }
    yArr[ti] = row;
  }
  const executionTimeMs = Date.now() - t0;
  return {
    t: tArr,
    y: yArr,
    states: simRes.states,
    experiment: { startTime, stopTime, interval, tolerance: 1e-4 },
    telemetry: { executionTimeMs, stepCount: tArr.length },
  };
}

async function tryRunSysml2Simulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  if (!/\.(sysml|kerml|sysml2)($|\?|#)/i.test(params.uri) && doc?.languageId !== "sysml2") return null;

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read SysML v2 source for ${params.uri}` };
  }
  const t0 = Date.now();
  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 10.0;
  const step = params.interval ?? Math.max((stopTime - startTime) / 200, 0.01);
  try {
    await context.parserService?.ensureLanguageParserLoaded?.("sysml2");
    const sysmlMod = await import("@modelscript/sysml2");
    const sysmlParser = context.parserService?.getParser?.("sysml2");
    if (sysmlParser && typeof sysmlMod.registerSysmlWasmParser === "function") {
      sysmlMod.registerSysmlWasmParser(
        sysmlParser as unknown as Parameters<typeof sysmlMod.registerSysmlWasmParser>[0],
      );
    }
    const simRes = await sysmlMod.simulateSysml2(text, { startTime, stopTime, step });
    const executionTimeMs = Date.now() - t0;
    return {
      t: simRes.t,
      y: simRes.y,
      states: simRes.states,
      experiment: { startTime, stopTime, interval: step, tolerance: 1e-6 },
      telemetry: { executionTimeMs, stepCount: simRes.t.length },
    };
  } catch (err: unknown) {
    return {
      t: [],
      y: [],
      states: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function tryRunFortranSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  if (!/\.(f|for|f77|f90|f95|f03|f08)($|\?|#)/i.test(params.uri)) return null;

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read Fortran source for ${params.uri}` };
  }
  const t0 = Date.now();
  const { simulateFortranRoutine } = await import("@modelscript/fortran");
  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 1.0;
  const dt = params.interval ?? Math.max((stopTime - startTime) / 100, 0.001);
  const simRes = await simulateFortranRoutine(text, {
    startTime,
    stopTime,
    dt,
    inputs: params.parameterOverrides,
  });
  const executionTimeMs = Date.now() - t0;
  return {
    t: simRes.t,
    y: simRes.y,
    states: simRes.states,
    experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
    telemetry: { executionTimeMs, stepCount: simRes.t.length },
  };
}

async function tryRunPsseSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  if (
    !/\.(raw|dyr|sav|psse)($|\?|#)/i.test(params.uri) &&
    doc?.languageId !== "psse" &&
    params.className !== "PsseCase"
  ) {
    return null;
  }

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read PSS/E source for ${params.uri}` };
  }
  const t0 = Date.now();
  const [, { getMergedPsseCase, parseRaw, simulatePsseTransient }] = await Promise.all([
    ensureBltWasmReady(context),
    import("@modelscript/psse"),
  ]);
  const unifiedWs = context.workspaceManager?.unifiedWorkspace;
  const parsed = unifiedWs ? getMergedPsseCase(unifiedWs, params.uri, text) : parseRaw(text);
  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 5.0;
  const dt = params.interval ?? 0.01;
  const simRes = simulatePsseTransient(parsed, {
    stopTime,
    timeStep: dt,
  });
  const tArr = simRes.t;
  const nStates = simRes.states.length;
  const yArr: number[][] = new Array(tArr.length);
  for (let ti = 0; ti < tArr.length; ti++) {
    const row = new Array<number>(nStates);
    for (let si = 0; si < nStates; si++) {
      row[si] = simRes.y[si]?.[ti] ?? 0;
    }
    yArr[ti] = row;
  }
  const executionTimeMs = Date.now() - t0;
  return {
    t: tArr,
    y: yArr,
    states: simRes.states,
    experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
    telemetry: { executionTimeMs, stepCount: tArr.length },
  };
}

async function tryRunPscadSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  if (!/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(params.uri) && doc?.languageId !== "pscad") return null;

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read PSCAD source for ${params.uri}` };
  }
  const t0 = Date.now();
  const {
    applySplices,
    planPscadEdits,
    registerPscadFortranSource,
    registerPscadSource,
    runPscadSimulationPipeline,
    serializePscadSnapshot,
  } = await import("@modelscript/pscad");
  let effectiveText = text;
  if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
    const ops: Array<{ type: "setParameter"; id: string; name: string; value: string }> = [];
    for (const [k, v] of Object.entries(params.parameterOverrides)) {
      const dotIdx = k.lastIndexOf(".");
      if (dotIdx > 0) {
        ops.push({ type: "setParameter", id: k.slice(0, dotIdx), name: k.slice(dotIdx + 1), value: String(v) });
      }
    }
    if (ops.length > 0) {
      const plan = planPscadEdits(effectiveText, ops);
      if (plan.splices.length > 0) {
        effectiveText = applySplices(effectiveText, plan.splices);
      }
    }
  }
  const openFortranDocs: Array<{ uri: string; text: string }> = [];
  if (typeof context.documents?.all === "function") {
    for (const openDoc of context.documents.all()) {
      if (/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(openDoc.uri)) {
        registerPscadSource(openDoc.uri, openDoc.getText());
      } else if (/\.(f90|f95|f03|f08|f77|for|f)($|\?|#)/i.test(openDoc.uri)) {
        const fText = openDoc.getText();
        registerPscadFortranSource(openDoc.uri, fText);
        openFortranDocs.push({ uri: openDoc.uri, text: fText });
      }
    }
  }
  if (openFortranDocs.length > 0 && /<sourcefile\b/i.test(effectiveText)) {
    const { lintFortranSource } = await import("@modelscript/fortran");
    const sourceFileRe = /<sourcefile\b[^>]*\bpath="([^"]+)"/gi;
    let sfMatch: RegExpExecArray | null;
    while ((sfMatch = sourceFileRe.exec(effectiveText)) !== null) {
      const refName = sfMatch[1]!.split(/[\\/]/).pop()?.toLowerCase();
      if (!refName) continue;
      const matchedDoc = openFortranDocs.find(
        (d) => d.uri.split(/[\\/]/).pop()?.split("?")[0]?.toLowerCase() === refName,
      );
      if (!matchedDoc) continue;
      const lintErr = lintFortranSource(matchedDoc.text).find((d) => d.severity === "error");
      if (lintErr) {
        const loc = lintErr.line ? ` (line ${lintErr.line})` : "";
        return {
          t: [],
          y: [],
          states: [],
          error: `Fortran compilation failed in '${sfMatch[1]}'${loc}: ${lintErr.message}`,
        };
      }
    }
  }
  registerPscadSource(params.uri, effectiveText);
  const pscxDurMatch = /<param\s+name="time_duration"\s+value="([^"]+)"/i.exec(effectiveText);
  const pscxDeclDur = pscxDurMatch ? Number.parseFloat(pscxDurMatch[1]!) : undefined;
  const pscxDtMatch = /<param\s+name="time_step"\s+value="([^"]+)"/i.exec(effectiveText);
  const pscxDeclDtSec = pscxDtMatch ? Number.parseFloat(pscxDtMatch[1]!) * 1e-6 : undefined;
  const resolvedDur =
    typeof params.stopTime === "number" &&
    params.stopTime > 0 &&
    !(pscxDeclDur && pscxDeclDur > 0 && params.stopTime === 10)
      ? params.stopTime
      : pscxDeclDur && pscxDeclDur > 0
        ? pscxDeclDur
        : undefined;
  const resolvedDt =
    typeof params.interval === "number" &&
    params.interval > 0 &&
    !(pscxDeclDtSec && pscxDeclDtSec > 0 && params.interval > 10 * pscxDeclDtSec && params.interval >= 1e-3)
      ? params.interval
      : undefined;
  const estDt = resolvedDt ?? (pscxDeclDtSec && pscxDeclDtSec > 0 ? pscxDeclDtSec : 50e-6);
  const estDur = resolvedDur ?? 0.2;
  const streamStride = Math.max(1, Math.floor(estDur / estDt / 40));
  const result = runPscadSimulationPipeline({
    documentText: effectiveText,
    runSimulation: true,
    durationSec: resolvedDur,
    timeStepSec: resolvedDt,
    exportComtrade: true,
    exportOut: true,
    exportPsout: true,
    verifyIeee2800: true,
    initialSnapshot: params.initialSnapshot,
    exportSnapshot: true,
    onStep:
      typeof context.connection?.sendNotification === "function"
        ? (timeSec, stepIndex, busVolts) => {
            if (stepIndex % streamStride !== 0) return;
            const voltages: Record<string, number> = {};
            for (const [bus, v] of busVolts.entries()) {
              voltages[`V_${bus}_a`] = v.a;
              voltages[`V_${bus}_b`] = v.b;
              voltages[`V_${bus}_c`] = v.c;
            }
            void context.connection.sendNotification("modelscript/simulationProgress", {
              uri: params.uri,
              timeSec,
              stepIndex,
              voltages,
            });
          }
        : undefined,
  });
  const sim = result.simulationResult;
  if (!sim) {
    const firstErr = result.diagnostics.find((d) => d.severity === "error");
    return {
      t: [],
      y: [],
      states: [],
      simulationReport: result.simulationReport,
      error: firstErr?.message ?? "No simulation result returned from PSCAD EMT solver.",
    };
  }
  const states: string[] = [];
  const series: Float64Array[] = [];
  for (const [bus, vals] of sim.busVoltages.entries()) {
    states.push(`V_${bus}`);
    series.push(vals);
    const phase = sim.busPhaseVoltages?.get(bus);
    if (phase) {
      states.push(`V_${bus}_a`, `V_${bus}_b`, `V_${bus}_c`);
      series.push(phase.a, phase.b, phase.c);
    }
  }
  for (const [br, vals] of sim.branchCurrents.entries()) {
    states.push(`I_${br}`);
    series.push(vals);
    const phase = sim.branchPhaseCurrents?.get(br);
    if (phase) {
      states.push(`I_${br}_a`, `I_${br}_b`, `I_${br}_c`);
      series.push(phase.a, phase.b, phase.c);
    }
  }
  if (sim.controlSignals) {
    for (const [sig, vals] of sim.controlSignals.entries()) {
      states.push(sig);
      series.push(vals);
    }
  }
  if (result.netlist.pgbChannels) {
    for (const pgb of result.netlist.pgbChannels) {
      if (!pgb.sourceSignal) continue;
      const raw =
        sim.controlSignals?.get(pgb.sourceSignal) ??
        sim.busVoltages.get(pgb.sourceSignal) ??
        sim.branchCurrents.get(pgb.sourceSignal);
      if (!raw) continue;
      const scale = pgb.scale !== undefined && pgb.scale !== 0 ? pgb.scale : 1;
      const scaled = scale === 1 ? raw : Float64Array.from(raw, (v) => v * scale);
      if (!states.includes(pgb.name)) {
        states.push(pgb.name);
        series.push(scaled);
      }
    }
  }
  const timeStepUs = result.settings.timeStepUs || 50;
  const plotStepUs = result.settings.plotStepUs || timeStepUs;
  const plotStride = plotStepUs > timeStepUs ? Math.max(1, Math.round(plotStepUs / timeStepUs)) : 1;
  const nSamples = sim.time.length;
  const tArr: number[] = [];
  const yArr: number[][] = [];
  const nStates = series.length;
  for (let ti = 0; ti < nSamples; ti += plotStride) {
    tArr.push(sim.time[ti]!);
    const row = new Array<number>(nStates);
    for (let si = 0; si < nStates; si++) {
      row[si] = series[si]?.[ti] ?? 0;
    }
    yArr.push(row);
  }
  let psoutBase64: string | undefined;
  if (result.pscadPsout && result.pscadPsout.length > 0) {
    if (typeof Buffer !== "undefined") {
      psoutBase64 = Buffer.from(result.pscadPsout).toString("base64");
    } else if (typeof btoa === "function") {
      let bin = "";
      for (let i = 0; i < result.pscadPsout.length; i += 8192) {
        bin += String.fromCharCode(...result.pscadPsout.subarray(i, i + 8192));
      }
      psoutBase64 = btoa(bin);
    }
  }
  const durationSec = tArr.length > 0 ? tArr[tArr.length - 1]! : (params.stopTime ?? 0.2);
  const dt = tArr.length > 1 ? tArr[1]! - tArr[0]! : (params.interval ?? 50e-6);
  return {
    t: tArr,
    y: yArr,
    states,
    experiment: { startTime: 0, stopTime: durationSec, interval: dt, tolerance: 1e-4 },
    telemetry: { executionTimeMs: Date.now() - t0, stepCount: tArr.length },
    complianceReport: result.complianceReport,
    simulationReport: result.simulationReport,
    pscadExports: {
      projectName: result.project,
      psoutBase64,
      comtrade: result.comtrade,
      pscadOut: result.pscadOut,
      snapshot: result.snapshot ? serializePscadSnapshot(result.snapshot) : undefined,
      graphFrames: result.netlist.graphFrames,
      nominalFreqHz: result.netlist.nominalFrequencyHz,
    },
  };
}

async function tryRunJsbsimSimulation(
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
  activeText: string,
): Promise<SimulateResponse | null> {
  if (
    !/\.(jsbsim|jsbsim\.xml)($|\?|#)/i.test(params.uri) &&
    doc?.languageId !== "jsbsim" &&
    !(/\.xml($|\?|#)/i.test(params.uri) && activeText.includes("<fdm_config"))
  ) {
    return null;
  }

  const text = activeText;
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read JSBSim source for ${params.uri}` };
  }
  const t0 = Date.now();
  const { parseJsbsim, solveFlightDynamics } = await import("@modelscript/jsbsim");
  const parsed = parseJsbsim(text, params.uri);
  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 10.0;
  const dt = params.interval ?? 0.02;
  const duration = Math.max(dt, stopTime - startTime);
  const simRes = solveFlightDynamics(parsed, {
    duration,
    timeStep: dt,
    ...(params.parameterOverrides?.["initialSpeedFps"] !== undefined
      ? { initialSpeedFps: params.parameterOverrides["initialSpeedFps"] }
      : {}),
    ...(params.parameterOverrides?.["initialAltitudeFt"] !== undefined
      ? { initialAltitudeFt: params.parameterOverrides["initialAltitudeFt"] }
      : {}),
    ...(params.parameterOverrides?.["elevatorDeg"] !== undefined
      ? { elevatorDeg: params.parameterOverrides["elevatorDeg"] }
      : {}),
    ...(params.parameterOverrides?.["throttle"] !== undefined
      ? { throttle: params.parameterOverrides["throttle"] }
      : {}),
  });
  const states = [
    "altitude_ft",
    "speed_fps",
    "mach",
    "alpha_deg",
    "beta_deg",
    "pitch_deg",
    "roll_deg",
    "yaw_deg",
    "p_deg_s",
    "q_deg_s",
    "r_deg_s",
  ];
  const tArr = simRes.trajectory.map((pt) => startTime + pt.time);
  const yArr = simRes.trajectory.map((pt) => [
    pt.altitudeFt,
    pt.speedFps,
    pt.mach,
    pt.alphaDeg,
    pt.betaDeg,
    pt.pitchDeg,
    pt.rollDeg,
    pt.yawDeg,
    pt.pRateDegSec,
    pt.qRateDegSec,
    pt.rRateDegSec,
  ]);
  return {
    t: tArr,
    y: yArr,
    states,
    variableMetadata: {
      altitude_ft: { unit: "ft", description: "Altitude above MSL" },
      speed_fps: { unit: "ft/s", description: "True airspeed" },
      mach: { unit: "1", description: "Mach number" },
      alpha_deg: { unit: "deg", description: "Angle of attack" },
      beta_deg: { unit: "deg", description: "Sideslip angle" },
      pitch_deg: { unit: "deg", description: "Pitch attitude angle (theta)" },
      roll_deg: { unit: "deg", description: "Roll attitude angle (phi)" },
      yaw_deg: { unit: "deg", description: "Heading / yaw angle (psi)" },
      p_deg_s: { unit: "deg/s", description: "Body roll rate" },
      q_deg_s: { unit: "deg/s", description: "Body pitch rate" },
      r_deg_s: { unit: "deg/s", description: "Body yaw rate" },
    },
    experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
    telemetry: { executionTimeMs: Date.now() - t0, stepCount: tArr.length },
  };
}

async function tryRunCellmlSimulation(
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
  activeText: string,
): Promise<SimulateResponse | null> {
  if (
    !/\.cellml($|\?|#)/i.test(params.uri) &&
    doc?.languageId !== "cellml" &&
    !(
      /\.xml($|\?|#)/i.test(params.uri) &&
      (activeText.includes("/cellml/") || (/<model\b/.test(activeText) && /<component\b/.test(activeText)))
    )
  ) {
    return null;
  }

  const text = activeText;
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read CellML source for ${params.uri}` };
  }
  const t0 = Date.now();
  const { parseCellml, solveCellml } = await import("@modelscript/cellml");
  const parsed = parseCellml(text, params.uri);

  if (params.parameterOverrides && Object.keys(params.parameterOverrides).length > 0) {
    for (const comp of parsed.components.values()) {
      for (const v of comp.variables.values()) {
        const qual = `${comp.name}.${v.name}`;
        const overrideVal = params.parameterOverrides[qual] ?? params.parameterOverrides[v.name];
        if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
          v.initialValue = overrideVal;
        }
      }
    }
  }

  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? 10.0;
  const duration = Math.max(1e-6, stopTime - startTime);
  const rawDt =
    typeof params.interval === "number" && params.interval > 0
      ? params.interval
      : typeof params.numberOfIntervals === "number" && params.numberOfIntervals > 0
        ? duration / params.numberOfIntervals
        : Math.min(0.01, duration / 100);
  const dt = Math.max(rawDt, duration / 20000);
  const method = params.solver?.toLowerCase().includes("rush") ? "rush-larsen" : "rk4";

  const simRes = solveCellml(parsed, { duration, dt, method });

  const independentVars = new Set<string>();
  for (const comp of parsed.components.values()) {
    for (const eq of comp.equations) {
      if (eq.isOde && eq.independentVariable) {
        independentVars.add(`${comp.name}.${eq.independentVariable}`);
      }
    }
    for (const v of comp.variables.values()) {
      if ((v.name === "time" || v.name === "t") && v.initialValue === undefined) {
        independentVars.add(`${comp.name}.${v.name}`);
      }
    }
  }

  const states: string[] = [];
  const allQualified: string[] = [];
  const variableMetadata: Record<string, VariableMeta> = {};
  const cellmlParams: SimParameterInfo[] = [];

  for (const comp of parsed.components.values()) {
    for (const v of comp.variables.values()) {
      const qual = `${comp.name}.${v.name}`;
      allQualified.push(qual);
      if (!independentVars.has(qual)) {
        states.push(qual);
      }
      variableMetadata[qual] = {
        ...(v.units ? { unit: v.units } : {}),
        description: `CellML variable ${v.name} in component ${comp.name}`,
      };
      if (v.initialValue !== undefined && Number.isFinite(v.initialValue)) {
        cellmlParams.push({
          name: qual,
          type: "real",
          defaultValue: v.initialValue,
          step: Math.abs(v.initialValue) > 0 ? Math.abs(v.initialValue) * 0.1 : 0.1,
          ...(v.units ? { unit: v.units } : {}),
          description: `Initial / parameter value for ${v.name} in ${comp.name}`,
        });
      }
    }
  }

  const finalStates = states.length > 0 ? states : allQualified;
  const tArr = simRes.time.map((ti) => startTime + ti);
  const yArr: number[][] = new Array(tArr.length);
  for (let ti = 0; ti < tArr.length; ti++) {
    const row = new Array<number>(finalStates.length);
    for (let si = 0; si < finalStates.length; si++) {
      const name = finalStates[si]!;
      row[si] = simRes.variables[name]?.[ti] ?? 0;
    }
    yArr[ti] = row;
  }

  return {
    t: tArr,
    y: yArr,
    states: finalStates,
    parameters: cellmlParams,
    variableMetadata,
    experiment: { startTime, stopTime, interval: dt, tolerance: 1e-4 },
    telemetry: { executionTimeMs: Date.now() - t0, stepCount: tArr.length },
  };
}

/**
 * Dispatches standalone non-Modelica / polyglot co-simulation runners before DAE flattening.
 * Returns `null` when the target should proceed to SSP / polyglot DAE / Modelica flattening.
 */
export async function tryRunStandaloneDomainSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
  activeText: string,
): Promise<SimulateResponse | null> {
  return (
    (await tryRunPolyglotCosimPlan(context, params, activeText)) ??
    (await tryRunSpiceSimulation(context, params, doc)) ??
    (await tryRunKicadSimulation(context, params, doc)) ??
    (await tryRunAtopileSimulation(context, params, doc)) ??
    (await tryRunUrdfSimulation(context, params, doc)) ??
    (await tryRunSysml2Simulation(context, params, doc)) ??
    (await tryRunFortranSimulation(context, params, doc)) ??
    (await tryRunPsseSimulation(context, params, doc)) ??
    (await tryRunPscadSimulation(context, params, doc)) ??
    (await tryRunJsbsimSimulation(params, doc, activeText)) ??
    (await tryRunCellmlSimulation(params, doc, activeText))
  );
}
