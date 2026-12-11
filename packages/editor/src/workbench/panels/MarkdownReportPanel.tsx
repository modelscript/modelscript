// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MarkdownViewer } from "../markdown/MarkdownViewer.js";
import type { MarkdownRequirementItem } from "../markdown/macros/RequirementsMacro.js";
import { getRequirementsInEditor, resolveMarkdownVarsInEditor } from "../util/lsp-bridge.js";

export interface MarkdownReportPanelProps {
  content: string;
  activeFileName?: string | undefined;
  projectFiles?: Record<string, string> | undefined;
  colorMode?: "light" | "dark" | undefined;
}

function fileStem(fileName: string): string {
  const base = fileName.split("/").pop() ?? fileName;
  return base.replace(/\.[^.]+$/, "");
}

function parseSysmlFallback(projectFiles: Record<string, string>): {
  vars: Record<string, string>;
  reqs: MarkdownRequirementItem[];
} {
  const vars: Record<string, string> = {};
  const reqs: MarkdownRequirementItem[] = [];

  for (const [fname, text] of Object.entries(projectFiles)) {
    const lower = fname.toLowerCase();
    if (lower.endsWith(".f90") || lower.endsWith(".f")) {
      const stem = fileStem(fname);
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("!")) continue;
        const m =
          /^(?:real\s*\([^)]*\)\s*,\s*parameter\s*::\s*)?([a-zA-Z_]\w*)\s*=\s*([+-]?\d+(?:\.\d+)?(?:[dDeE][+-]?\d+)?)\b/.exec(
            trimmed,
          );
        if (m) {
          const name = m[1]!;
          const normalized = m[2]!.replace(/[dD]/g, "e");
          const num = Number(normalized);
          const formatted = Number.isFinite(num) ? String(num) : normalized;
          vars[`fortran.${stem}.${name}`] = formatted;
          if (vars[`fortran.${name}`] === undefined) vars[`fortran.${name}`] = formatted;
        }
      }
      continue;
    }
    if (lower.endsWith(".mo")) {
      const stem = fileStem(fname);
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("//")) continue;
        const m =
          /^\s*(?:parameter|constant)\s+(?:Real|Integer)\s+([a-zA-Z_]\w*)\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
            line,
          );
        if (m) {
          const name = m[1]!;
          const val = m[2]!;
          vars[`modelica.${stem}.${name}`] = val;
          if (vars[`modelica.${name}`] === undefined) vars[`modelica.${name}`] = val;
        }
      }
      continue;
    }
    if (!lower.endsWith(".sysml")) continue;
    const pkgMatch = /\bpackage\s+([A-Za-z_]\w*)/.exec(text);
    const pkgName = pkgMatch?.[1] ?? "";

    const lines = text.split(/\r?\n/);
    const scopeStack: Array<{ name: string; depth: number }> = [];
    let braceDepth = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const blockMatch =
        /\b(?:package|part\s+def|part|requirement\s+def|verification\s+def)\s+([A-Za-z_]\w*)\s*\{/.exec(line);
      const opens = (line.match(/\{/g) ?? []).length;
      const closes = (line.match(/\}/g) ?? []).length;
      if (blockMatch && opens > closes) {
        scopeStack.push({ name: blockMatch[1]!, depth: braceDepth + 1 });
      }

      const attrMatch = /\battribute\s+([A-Za-z_]\w*)(?:\s*:\s*[^=;]+)?\s*=\s*([^;]+);/.exec(line);
      if (attrMatch) {
        const attrName = attrMatch[1]!;
        const attrVal = attrMatch[2]!.trim();
        const qualified = [...scopeStack.map((s) => s.name), attrName].join(".");
        if (qualified) vars[qualified] = attrVal;
        if (pkgName && !qualified.startsWith(`${pkgName}.`)) {
          vars[`${pkgName}.${attrName}`] = attrVal;
        }
        if (vars[attrName] === undefined) vars[attrName] = attrVal;
      }

      const reqMatch = /\brequirement\s+(?:def\s+)?([A-Za-z_]\w*)\s*\{/.exec(line);
      if (reqMatch) {
        const reqName = reqMatch[1]!;
        const windowText = lines.slice(i, Math.min(lines.length, i + 8)).join(" ");
        const docMatch = /doc\s*\/\*\s*([\s\S]*?)\s*\*\//.exec(windowText);
        const satisfied = new RegExp(`\\bsatisfy\\s+${reqName}\\b`).test(text);
        const verified = new RegExp(`\\bverify\\s+${reqName}\\b`).test(text);
        reqs.push({
          id: pkgName ? `${pkgName}.${reqName}` : reqName,
          name: reqName,
          text: docMatch?.[1]?.replace(/\s+/g, " ").trim() ?? reqName,
          status: satisfied && verified ? "Satisfied" : satisfied ? "Satisfied" : "Declared",
        });
      }

      braceDepth += opens - closes;
      while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.depth > braceDepth) {
        scopeStack.pop();
      }
    }
  }

  return { vars, reqs };
}

export const MarkdownReportPanel: React.FC<MarkdownReportPanelProps> = ({
  content,
  activeFileName,
  projectFiles,
  colorMode = "dark",
}) => {
  const isDark = colorMode === "dark";
  const [contextVars, setContextVars] = useState<Record<string, string>>({});
  const [requirements, setRequirements] = useState<MarkdownRequirementItem[]>([]);
  const [diagrams, setDiagrams] = useState<Record<string, string>>({});
  const [simState, setSimState] = useState<"idle" | "running" | "done" | "error">("idle");
  const [simError, setSimError] = useState<string | null>(null);
  const [hasComtradeData, setHasComtradeData] = useState(false);
  const latestComtradeRef = useRef<{
    result: unknown;
    stationName: string;
    freqHz: number;
  } | null>(null);
  const lastAutoEmtKeyRef = useRef<string>("");

  const filesMap = useMemo<Record<string, string>>(() => projectFiles ?? {}, [projectFiles]);
  const hasPscx = useMemo(() => Object.keys(filesMap).some((f) => f.toLowerCase().endsWith(".pscx")), [filesMap]);

  useEffect(() => {
    let cancelled = false;
    const theme = isDark ? "dark" : "light";

    // 1. Apply lightweight SysML fallback synchronously for instant initial paint
    const fallback = parseSysmlFallback(filesMap);
    if (Object.keys(fallback.vars).length > 0) {
      setContextVars((prev) => ({ ...fallback.vars, ...prev }));
    }
    if (fallback.reqs.length > 0) {
      setRequirements((prev) => (prev.length > 0 ? prev : fallback.reqs));
    }

    // Prefer a SysML or model file URI when querying LSP so we don't wait on an unmapped .md worker
    const modelFile =
      Object.keys(filesMap).find((f) => f.toLowerCase().endsWith(".sysml")) ??
      Object.keys(filesMap).find((f) => !f.toLowerCase().endsWith(".md")) ??
      activeFileName;
    const lspQueryUri = modelFile ? `file:///sandbox/${modelFile}` : undefined;

    const loadLspContext = async () => {
      try {
        const withTimeout = <T,>(p: Promise<T>, ms: number, fallbackVal: T): Promise<T> =>
          Promise.race([p, new Promise<T>((resolve) => setTimeout(() => resolve(fallbackVal), ms))]);
        const [lspVars, lspReqs] = await Promise.all([
          withTimeout(
            resolveMarkdownVarsInEditor(lspQueryUri).catch(() => ({}) as Record<string, string>),
            2000,
            {} as Record<string, string>,
          ),
          withTimeout(
            getRequirementsInEditor(lspQueryUri).catch(() => []),
            2000,
            [],
          ),
        ]);
        if (cancelled) return;
        if (lspVars && Object.keys(lspVars).length > 0) {
          setContextVars((prev) => ({ ...prev, ...lspVars }));
        }
        if (Array.isArray(lspReqs) && lspReqs.length > 0) {
          setRequirements(lspReqs);
        }
      } catch {
        // Fallback SysML extraction remains active
      }
    };

    const loadPsseContext = async () => {
      const rawEntries = Object.entries(filesMap).filter(([f]) => f.toLowerCase().endsWith(".raw"));
      if (rawEntries.length === 0) return;
      try {
        const [{ analyzeN1Contingencies, calculateShortCircuit, parseRaw, solvePowerFlow }, { renderPsseSvg }] =
          await Promise.all([import("@modelscript/psse"), import("@modelscript/diagram/psse-diagram-builder")]);
        const psseVars: Record<string, string> = {};
        const psseDiagrams: Record<string, string> = {};
        let first = true;
        for (const [fname, rawText] of rawEntries) {
          const stem = fileStem(fname);
          const rawCase = parseRaw(rawText);
          const busesCount = rawCase.buses.size;
          const branchesCount = (rawCase.branches?.length ?? 0) + (rawCase.transformers?.length ?? 0);
          const gensCount = rawCase.generators?.length ?? 0;

          let pf: ReturnType<typeof solvePowerFlow> | undefined;
          try {
            pf = solvePowerFlow(rawCase, { algorithm: "newton_raphson", adjustTaps: true, adjustSwitchedShunts: true });
          } catch {
            // Keep schematic even if power flow fails
          }

          const hasGeo = Boolean(rawCase.substations?.some((s) => Boolean(s.lati || s.long)));
          const svg = renderPsseSvg(
            rawCase as unknown as Parameters<typeof renderPsseSvg>[0],
            pf as unknown as Parameters<typeof renderPsseSvg>[1],
            {
              theme,
              layoutMode: hasGeo ? "geographic" : "auto",
              showVoltageHeatmap: true,
              animateFlows: false,
            },
          );
          psseDiagrams[fname] = svg;
          psseDiagrams[stem] = svg;

          let vMin = Infinity;
          let vMax = -Infinity;
          let vMinBus = "—";
          for (const b of pf?.buses ?? []) {
            if (b.vm < vMin) {
              vMin = b.vm;
              vMinBus = `${b.name.trim()} (${b.baseKv} kV)`;
            }
            if (b.vm > vMax) vMax = b.vm;
          }
          let maxLoadPct = 0;
          for (const br of pf?.branches ?? []) {
            if (typeof br.loadingPercent === "number" && br.loadingPercent > maxLoadPct) {
              maxLoadPct = br.loadingPercent;
            }
          }

          let n1Total = "—";
          let n1Secure = "—";
          let n1Violations = "—";
          let n1Status = "Not Screened";
          try {
            const n1 = analyzeN1Contingencies(rawCase, { vMinPu: 0.9, vMaxPu: 1.1 });
            const viols = n1.warningCount + n1.violationCount + n1.collapseCount;
            n1Total = String(n1.totalContingencies);
            n1Secure = String(n1.secureCount);
            n1Violations = String(viols);
            n1Status = `${n1.secureCount}/${n1.totalContingencies} Secure`;
          } catch {
            // Keep default N-1 fields if screening fails
          }

          let poiIscKa = "—";
          let poiScr = "—";
          let poiBusName = "—";
          try {
            const sc = calculateShortCircuit(rawCase);
            const pvBusNums = new Set(
              Array.from(rawCase.buses.values())
                .filter((b) => b.ide === 2 || b.ide === 3)
                .map((b) => b.i),
            );
            const palmyraBus = sc.buses.find((b) => /palmyra/i.test(b.name));
            const targetScBus =
              palmyraBus ??
              sc.buses.filter((b) => pvBusNums.has(b.busNumber)).sort((a, b) => b.baseKv - a.baseKv)[0] ??
              sc.buses[0];
            if (targetScBus) {
              const genMva = (rawCase.generators ?? [])
                .filter((g) => g.i === targetScBus.busNumber && g.stat !== 0)
                .reduce((acc, g) => acc + (g.mbase > 0 ? g.mbase : 100), 0);
              const baseMva = genMva > 0 ? genMva : /palmyra/i.test(targetScBus.name) ? 460 : 100;
              poiBusName = targetScBus.name.trim();
              poiIscKa = targetScBus.ik3PhaseKa.toFixed(2);
              poiScr = (targetScBus.sk3PhaseMva / baseMva).toFixed(2);
            }
          } catch {
            // Keep default short-circuit fields if calculation fails
          }

          const metrics: Record<string, string> = {
            buses: String(busesCount),
            branches: String(branchesCount),
            generators: String(gensCount),
            converged: pf ? (pf.converged ? "Converged" : "Did Not Converge") : "Not Solved",
            iterations: pf ? String(pf.iterations) : "—",
            vMinPu: Number.isFinite(vMin) ? vMin.toFixed(4) : "—",
            vMaxPu: Number.isFinite(vMax) ? vMax.toFixed(4) : "—",
            vMinBus,
            maxLoadingPct: pf ? maxLoadPct.toFixed(1) : "—",
            totalGenMw: pf ? pf.totalGenMw.toFixed(1) : "—",
            totalLoadMw: pf ? pf.totalLoadMw.toFixed(1) : "—",
            totalLossMw: pf ? pf.totalLossMw.toFixed(1) : "—",
            n1Total,
            n1Secure,
            n1Violations,
            n1Status,
            poiIscKa,
            poiScr,
            poiBusName,
          };

          for (const [k, v] of Object.entries(metrics)) {
            psseVars[`psse.${stem}.${k}`] = v;
            if (first) psseVars[`psse.${k}`] = v;
          }
          first = false;
        }
        if (!cancelled) {
          setContextVars((prev) => ({ ...prev, ...psseVars }));
          setDiagrams((prev) => ({ ...prev, ...psseDiagrams }));
        }
      } catch {
        // Ignore optional PSS/E failure
      }
    };

    const loadPscadStaticContext = async () => {
      const pscxEntries = Object.entries(filesMap).filter(([f]) => f.toLowerCase().endsWith(".pscx"));
      if (pscxEntries.length === 0) return;
      try {
        const [{ parsePscx, lintPscx }, { renderPscadSvg }] = await Promise.all([
          import("@modelscript/pscad"),
          import("@modelscript/diagram/pscad-diagram-builder"),
        ]);
        const pscadVars: Record<string, string> = {};
        const pscadDiagrams: Record<string, string> = {};
        let first = true;
        for (const [fname, xmlText] of pscxEntries) {
          const stem = fileStem(fname);
          const project = parsePscx(xmlText);
          const lints = lintPscx(project, { tier: "fast" });
          const errCount = lints.filter((d) => d.severity === "error").length;
          const warnCount = lints.filter((d) => d.severity === "warning").length;
          const svg = renderPscadSvg(project, { theme });
          pscadDiagrams[fname] = svg;
          pscadDiagrams[stem] = svg;

          const metrics: Record<string, string> = {
            components: String(project.rootModule.components.length),
            buses: String(project.rootModule.buses.length),
            wires: String(project.rootModule.wires.length),
            nominalHz: String(project.settings.frequencyHz ?? 50),
            timeStepUs: String(project.settings.timeStepUs ?? 50),
            durationSec: String(project.settings.durationSec ?? 0.4),
            lintErrors: String(errCount),
            lintWarnings: String(warnCount),
          };

          for (const [k, v] of Object.entries(metrics)) {
            pscadVars[`pscad.${stem}.${k}`] = v;
            if (first) pscadVars[`pscad.${k}`] = v;
          }
          first = false;
        }
        if (!cancelled) {
          setContextVars((prev) => ({
            "pscad.simStatus": "Pending",
            "pscad.simSteps": "—",
            "pscad.simMs": "—",
            "pscad.movEnergyKj": "—",
            "pscad.nonFiniteSignals": "—",
            "pscad.thdPercent": "—",
            "pscad.ieee519LimitPct": "—",
            "pscad.ieee519Status": "Pending",
            "pscad.ieee2800Status": "Pending",
            "pscad.ieee2800Passed": "—",
            "pscad.ieee2800Total": "—",
            "pscad.ieee2800Summary": "Pending EMT Run",
            ...prev,
            ...pscadVars,
          }));
          setDiagrams((prev) => ({ ...prev, ...pscadDiagrams }));
        }
      } catch {
        // Ignore optional PSCAD failure
      }
    };

    void Promise.all([loadLspContext(), loadPsseContext(), loadPscadStaticContext()]);
    return () => {
      cancelled = true;
    };
  }, [filesMap, activeFileName, isDark]);

  const runLiveEmt = useCallback(async () => {
    const pscxEntries = Object.entries(filesMap).filter(([f]) => f.toLowerCase().endsWith(".pscx"));
    if (pscxEntries.length === 0) return;

    setSimState("running");
    setSimError(null);
    setContextVars((prev) => ({ ...prev, "pscad.simStatus": "Running..." }));

    try {
      const {
        evaluateHarmonicDistortion,
        getIeee519Limits,
        parsePscx,
        runEmtSimulationFromXmlAsync,
        verifyIeee2800Compliance,
      } = await import("@modelscript/pscad");
      const updates: Record<string, string> = {};
      let first = true;

      for (const [fname, xmlText] of pscxEntries) {
        const stem = fileStem(fname);
        const proj = parsePscx(xmlText);
        const dtSec = Math.max(1e-6, (proj.settings.timeStepUs || 40) * 1e-6);
        const durSec = Math.max(dtSec * 10, proj.settings.durationSec || 0.4);
        const freqHz = proj.settings.frequencyHz || 50;

        const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
        const { netlist, result } = await runEmtSimulationFromXmlAsync(xmlText, {
          timeStepSec: dtSec,
          durationSec: durSec,
        });
        const elapsedMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;

        let nonFinite = 0;
        const scanMap = (m?: Map<string, Float64Array>) => {
          if (!m) return;
          for (const [, arr] of m) {
            for (let i = 0; i < arr.length; i++) {
              if (!Number.isFinite(arr[i]!)) {
                nonFinite++;
                break;
              }
            }
          }
        };
        scanMap(result.busVoltages);
        scanMap(result.branchCurrents);
        scanMap(result.controlSignals);

        let movTotalKj = 0;
        if (result.surgeArresterEnergies) {
          for (const e of result.surgeArresterEnergies.values()) {
            movTotalKj += e;
          }
        }

        // Generic POI selection: highest-voltage bus (preferring POI-named bus on tie)
        let poiBusId: string | undefined;
        let poiBaseKv = 0;
        let poiScore = -1;
        for (const [bid, bus] of netlist.buses) {
          if (!result.busVoltages.has(bid)) continue;
          const baseKv = bus.baseKv > 0 ? bus.baseKv : 0;
          const isPoiNamed = /poi/i.test(bid) || /poi/i.test(bus.name) ? 1 : 0;
          const score = baseKv * 10 + isPoiNamed;
          if (score > poiScore) {
            poiScore = score;
            poiBusId = bid;
            poiBaseKv = baseKv > 0 ? baseKv : 230.0;
          }
        }
        const vPoiArr = poiBusId ? result.busVoltages.get(poiBusId) : undefined;
        const vPoiAbc = poiBusId ? result.busPhaseVoltages.get(poiBusId) : undefined;

        let ibrBranchId: string | undefined;
        if (poiBusId) {
          const connected = netlist.buses.get(poiBusId)?.connectedBranchIds ?? [];
          ibrBranchId = connected.find((id) => result.branchCurrents.has(id));
        }
        if (!ibrBranchId) {
          ibrBranchId = result.branchCurrents.keys().next().value;
        }
        const iIbrArr = ibrBranchId ? result.branchCurrents.get(ibrBranchId) : undefined;
        const iIbrAbc = ibrBranchId ? result.branchPhaseCurrents.get(ibrBranchId) : undefined;

        let thdPercent = "—";
        let ieee519LimitPct = "—";
        let ieee519Status = "—";
        if (vPoiArr && vPoiArr.length >= 16) {
          const limits = getIeee519Limits(poiBaseKv || 230.0);
          const harm = evaluateHarmonicDistortion(result.time, vPoiArr, freqHz);
          thdPercent = harm.thdPercent.toFixed(2);
          ieee519LimitPct = limits.voltageThdLimitPercent.toFixed(1);
          ieee519Status = harm.thdPercent <= limits.voltageThdLimitPercent ? "PASS" : "FAIL";
        }

        let ieee2800Status = "—";
        let ieee2800Passed = "—";
        let ieee2800Total = "—";
        let ieee2800Summary = "Not Evaluated";
        if (vPoiArr && iIbrArr && result.time.length > 0) {
          try {
            const firstFault = netlist.faults?.[0];
            const faultStartSec = firstFault?.startSec ?? Math.min(0.1, durSec * 0.25);
            const faultDurationSec = firstFault
              ? Math.max(0.02, firstFault.endSec - firstFault.startSec)
              : Math.min(0.12, durSec * 0.3);
            const preKv = poiBaseKv || 230.0;
            const faultEndSec = faultStartSec + faultDurationSec;
            let vMaxDuringFault = 0;
            for (let i = 0; i < result.time.length; i++) {
              const t = result.time[i]!;
              if (t >= faultStartSec + 0.02 && t <= faultEndSec) {
                const absV = Math.abs(vPoiArr[i]!);
                if (absV > vMaxDuringFault) vMaxDuringFault = absV;
              }
            }
            const measuredFaultKv =
              vMaxDuringFault > 0 ? (vMaxDuringFault * Math.sqrt(3)) / (Math.SQRT2 * 1e3) : preKv * 0.5;
            const rep = verifyIeee2800Compliance(
              proj.name || stem,
              netlist,
              {
                time: result.time,
                vPoi: vPoiArr,
                iIbr: iIbrArr,
                ...(vPoiAbc ? { vPoiAbc } : {}),
                ...(iIbrAbc ? { iIbrAbc } : {}),
              },
              {
                faultStartSec,
                faultDurationSec,
                vPreFaultKv: preKv,
                vFaultKv: Math.min(preKv, measuredFaultKv),
              },
            );
            const passedCnt = rep.checks.filter((c) => c.status === "PASS").length;
            ieee2800Status = rep.overallStatus;
            ieee2800Passed = String(passedCnt);
            ieee2800Total = String(rep.checks.length);
            ieee2800Summary = `${passedCnt}/${rep.checks.length} Checks Passed`;
          } catch {
            // Keep default values if compliance check throws
          }
        }

        if (first) {
          latestComtradeRef.current = {
            result,
            stationName: proj.name || stem,
            freqHz,
          };
          setHasComtradeData(true);
        }

        const simMetrics: Record<string, string> = {
          simStatus: nonFinite === 0 ? "Converged (Finite)" : `Diverged (${nonFinite} NaN)`,
          simSteps: String(result.time.length),
          simMs: elapsedMs.toFixed(0),
          movEnergyKj: movTotalKj.toFixed(3),
          nonFiniteSignals: String(nonFinite),
          thdPercent,
          ieee519LimitPct,
          ieee519Status,
          ieee2800Status,
          ieee2800Passed,
          ieee2800Total,
          ieee2800Summary,
        };
        for (const [k, v] of Object.entries(simMetrics)) {
          updates[`pscad.${stem}.${k}`] = v;
          if (first) updates[`pscad.${k}`] = v;
        }
        first = false;
      }

      setContextVars((prev) => ({ ...prev, ...updates }));
      setSimState("done");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSimError(msg);
      setSimState("error");
      setContextVars((prev) => ({ ...prev, "pscad.simStatus": "Error" }));
    }
  }, [filesMap]);

  const downloadComtrade = useCallback(async () => {
    const snap = latestComtradeRef.current;
    if (!snap) return;
    try {
      const { emtResultToComtrade, writeComtradeCff } = await import("@modelscript/pscad");
      const record = emtResultToComtrade(
        snap.result as Parameters<typeof emtResultToComtrade>[0],
        snap.stationName,
        "EMT01",
        snap.freqHz,
      );
      const cff = writeComtradeCff(record);
      const blob = new Blob([cff], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${snap.stationName}.cff`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      setSimError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Trigger initial EMT evaluation in background after first paint if report references sim metrics
  useEffect(() => {
    const pscxKey = Object.entries(filesMap)
      .filter(([f]) => f.toLowerCase().endsWith(".pscx"))
      .map(([f, c]) => `${f}:${c.length}`)
      .join("|");
    if (!pscxKey || pscxKey === lastAutoEmtKeyRef.current) return;
    if (!content.includes("pscad.sim") && !content.includes("movEnergyKj")) return;
    const timer = setTimeout(() => {
      lastAutoEmtKeyRef.current = pscxKey;
      void runLiveEmt();
    }, 60);
    return () => clearTimeout(timer);
  }, [filesMap, content, runLiveEmt]);

  const effectiveRequirements = useMemo<MarkdownRequirementItem[]>(() => {
    if (requirements.length === 0) return requirements;
    const vMin = Number(contextVars["psse.vMinPu"]);
    const vMax = Number(contextVars["psse.vMaxPu"]);
    const poiScr = Number(contextVars["psse.poiScr"]);
    const ieee519Status = contextVars["pscad.ieee519Status"];
    const ieee2800Status = contextVars["pscad.ieee2800Status"];
    const nonFinite = contextVars["pscad.nonFiniteSignals"];

    return requirements.map((req) => {
      const n = req.name;
      if (n === "VoltageBoundsReq" && Number.isFinite(vMin) && Number.isFinite(vMax)) {
        return { ...req, status: vMin >= 0.9 && vMax <= 1.1 ? "Satisfied" : "Violated" };
      }
      if (n === "WeakGridScrReq" && Number.isFinite(poiScr)) {
        return { ...req, status: poiScr >= 1.5 ? "Satisfied" : "Violated" };
      }
      if (n === "HarmonicQualityReq" && (ieee519Status === "PASS" || ieee519Status === "FAIL")) {
        return { ...req, status: ieee519Status === "PASS" ? "Satisfied" : "Violated" };
      }
      if (
        (n === "FaultRideThroughReq" || n === "SurgeProtectionBilReq") &&
        (ieee2800Status === "PASS" || ieee2800Status === "FAIL")
      ) {
        const finiteOk = nonFinite === undefined || nonFinite === "—" || nonFinite === "0";
        return { ...req, status: ieee2800Status === "PASS" && finiteOk ? "Satisfied" : "Violated" };
      }
      return req;
    });
  }, [requirements, contextVars]);

  return (
    <div
      style={{
        width: "100%",
        height: "100%",
        overflowY: "auto",
        backgroundColor: isDark ? "#0d1117" : "#ffffff",
        color: isDark ? "#e2e8f0" : "#0f172a",
        display: "flex",
        flexDirection: "column",
      }}
      data-testid="markdown-report-panel"
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          padding: "8px 18px",
          borderBottom: `1px solid ${isDark ? "rgba(148, 163, 184, 0.18)" : "rgba(15, 23, 42, 0.1)"}`,
          background: isDark ? "rgba(15, 23, 42, 0.72)" : "rgba(248, 250, 252, 0.9)",
          fontSize: 12,
          flexShrink: 0,
        }}
      >
        <span style={{ fontWeight: 600, color: isDark ? "#cbd5e1" : "#334155" }}>
          Live Engineering Report{activeFileName ? ` · ${activeFileName}` : ""}
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {simError ? <span style={{ color: "#ef4444", fontSize: 11 }}>{simError}</span> : null}
          {hasComtradeData ? (
            <button
              type="button"
              onClick={() => void downloadComtrade()}
              data-testid="download-comtrade-btn"
              style={{
                padding: "4px 10px",
                borderRadius: 6,
                border: `1px solid ${isDark ? "rgba(34, 197, 94, 0.4)" : "rgba(22, 163, 74, 0.35)"}`,
                background: isDark ? "rgba(34, 197, 94, 0.14)" : "rgba(22, 163, 74, 0.09)",
                color: isDark ? "#86efac" : "#15803d",
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Download COMTRADE (.cff)
            </button>
          ) : null}
          {hasPscx ? (
            <button
              type="button"
              onClick={() => void runLiveEmt()}
              disabled={simState === "running"}
              style={{
                padding: "4px 10px",
                borderRadius: 6,
                border: `1px solid ${isDark ? "rgba(56, 189, 248, 0.4)" : "rgba(2, 132, 199, 0.35)"}`,
                background: isDark ? "rgba(14, 165, 233, 0.16)" : "rgba(2, 132, 199, 0.1)",
                color: isDark ? "#7dd3fc" : "#0369a1",
                fontSize: 11,
                fontWeight: 600,
                cursor: simState === "running" ? "wait" : "pointer",
              }}
            >
              {simState === "running" ? "Running EMT…" : simState === "done" ? "Re-run Live EMT" : "Run Live EMT"}
            </button>
          ) : null}
        </div>
      </div>

      <div style={{ padding: "20px 28px", maxWidth: 980, width: "100%", margin: "0 auto", boxSizing: "border-box" }}>
        <MarkdownViewer
          content={content}
          context={contextVars}
          requirements={effectiveRequirements}
          diagrams={diagrams}
          colorMode={colorMode}
        />
      </div>
    </div>
  );
};
