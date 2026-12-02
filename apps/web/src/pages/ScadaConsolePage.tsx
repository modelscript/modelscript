// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useEffect, useState } from "react";

interface ScadaBus {
  busId: string;
  name: string;
  baseKv: number;
  vmPu: number;
  vaDeg: number;
  pLoadMw: number;
}

interface ScadaBreaker {
  deviceId: string;
  name: string;
  kind: string;
  closed: boolean;
}

interface ScadaGenerator {
  genId: string;
  name: string;
  pMw: number;
  pMinMw: number;
  pMaxMw: number;
}

interface ScadaAlarm {
  alarmId: string;
  tagId: string;
  busId?: string;
  priority: string;
  state: string;
  message: string;
}

interface SafetyStage {
  stage: string;
  passed: boolean;
  latencyMs: number;
  summary: string;
}

interface SafetyVerdictResponse {
  verdict: {
    allowed: boolean;
    blockedByStage?: string;
    reason: string;
    recommendedSafeSetpoint?: number;
    stages: SafetyStage[];
    token?: { tokenId: string; expiresAtMs: number };
  };
  sld?: { svg: string };
}

const DEFAULT_SUBSTATION_PRESET = {
  balancingAuthority: "ERCOT",
  substationName: "SubWest_138",
  gridModel: {
    modelId: "SubWest_3Bus",
    substationName: "SubWest_138",
    baseMva: 100,
    frequencyHz: 60,
    buses: [
      {
        busId: "Bus1",
        name: "Slack 138kV",
        baseKv: 138,
        vmPu: 1.01,
        vaDeg: 0,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 0,
        qLoadMvar: 0,
        isSlack: true,
        isEnergized: true,
      },
      {
        busId: "Bus2",
        name: "North Feeder",
        baseKv: 138,
        vmPu: 0.992,
        vaDeg: -1.2,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 28,
        qLoadMvar: 5,
        isEnergized: true,
      },
      {
        busId: "Bus3",
        name: "South Feeder",
        baseKv: 138,
        vmPu: 0.988,
        vaDeg: -1.8,
        minVmPu: 0.95,
        maxVmPu: 1.05,
        pLoadMw: 22,
        qLoadMvar: 4,
        isEnergized: true,
      },
    ],
    branches: [
      {
        branchId: "L12",
        name: "Line 1-2",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        kind: "LINE",
        rPu: 0.01,
        xPu: 0.05,
        rateMva: 80,
        inService: true,
      },
      {
        branchId: "L23",
        name: "Line 2-3",
        fromBusId: "Bus2",
        toBusId: "Bus3",
        kind: "LINE",
        rPu: 0.01,
        xPu: 0.05,
        rateMva: 80,
        inService: true,
      },
      {
        branchId: "L13",
        name: "Line 1-3",
        fromBusId: "Bus1",
        toBusId: "Bus3",
        kind: "LINE",
        rPu: 0.01,
        xPu: 0.05,
        rateMva: 80,
        inService: true,
      },
    ],
    breakers: [
      {
        deviceId: "CB_101",
        name: "CB_101",
        kind: "CBR",
        fromBusId: "Bus1",
        toBusId: "Bus2",
        bay: "Bay1",
        closed: true,
        loadBreakCapable: true,
        earthSwitchLinkedId: "ESW_1",
      },
      {
        deviceId: "ESW_1",
        name: "ESW_1",
        kind: "ESW",
        fromBusId: "Bus2",
        toBusId: "Bus2",
        bay: "Bay1",
        closed: false,
        loadBreakCapable: false,
      },
    ],
    generators: [
      {
        genId: "G1",
        name: "Main Grid Tie",
        busId: "Bus1",
        kind: "SYNC_GEN",
        pMw: 45,
        qMvar: 5,
        pMinMw: 0,
        pMaxMw: 150,
        qMinMvar: -50,
        qMaxMvar: 50,
        inService: true,
      },
      {
        genId: "BESS_1",
        name: "SubWest BESS",
        busId: "Bus2",
        kind: "BESS",
        pMw: 5,
        qMvar: 2,
        pMinMw: -20,
        pMaxMw: 30,
        qMinMvar: -15,
        qMaxMvar: 15,
        inService: true,
      },
    ],
  },
};

export default function ScadaConsolePage(): React.ReactElement {
  const [mode, setMode] = useState<"sidecar" | "native">("sidecar");
  const [activeTab, setActiveTab] = useState<"sbo" | "whatif" | "alarms" | "copilot">("sbo");
  const [sldSvg, setSldSvg] = useState<string>("");
  const [buses, setBuses] = useState<ScadaBus[]>([]);
  const [breakers, setBreakers] = useState<ScadaBreaker[]>([]);
  const [generators, setGenerators] = useState<ScadaGenerator[]>([]);
  const [tagValues, setTagValues] = useState<Record<string, { value: unknown; quality: string }>>({});
  const [alarms, setAlarms] = useState<ScadaAlarm[]>([]);

  // SBO Shield state
  const [cmdDevice, setCmdDevice] = useState("BESS_1");
  const [cmdKind, setCmdKind] = useState("SETPOINT_P_MW");
  const [cmdValue, setCmdValue] = useState("10");
  const [verdict, setVerdict] = useState<SafetyVerdictResponse["verdict"] | null>(null);

  // What-If state
  const [deltaMw, setDeltaMw] = useState(0);
  const [whatIfResult, setWhatIfResult] = useState<{
    busVoltagesPu: Record<string, { nominal: number[]; lowerBound: number[]; upperBound: number[] }>;
    branchLoadingPercent: Record<string, number>;
    evaluationLatencyMs: number;
  } | null>(null);

  // Copilot state
  const [copilotCategory, setCopilotCategory] = useState<"status" | "contingency" | "switching" | "fault">("fault");
  const [copilotPrompt, setCopilotPrompt] = useState("Transformer trip and breaker earth switch interlock check");
  const [copilotOut, setCopilotOut] = useState<{
    computeDialM: number;
    maxSpread: number;
    triggeredKnowledgeRetrieval: boolean;
    answerSummary: string;
    citations: Array<{ chunkId: string; content: string }>;
  } | null>(null);

  const [statusMessage, setStatusMessage] = useState<string>("Ready");

  async function compilePreset(): Promise<void> {
    setStatusMessage("Compiling substation UNS, ISA-101 SLD & DAE twin...");
    const resp = await fetch("/api/v1/scada/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(DEFAULT_SUBSTATION_PRESET),
    });
    const data = await resp.json();
    if (resp.ok) {
      setSldSvg(data.sld?.svg ?? "");
      setBuses(data.topology?.buses ?? []);
      setBreakers(data.topology?.breakers ?? []);
      setGenerators(data.topology?.generators ?? []);
      setTagValues(data.tagValues ?? {});
      setStatusMessage(`Compiled ${data.tagCount} UNS tags for ${data.substationName}`);
    } else {
      setStatusMessage(data.error ?? "Compile failed");
    }
  }

  useEffect(() => {
    void compilePreset();
  }, []);

  async function runShieldVerify(): Promise<void> {
    const parsedVal =
      cmdKind.startsWith("BREAKER") || cmdKind.startsWith("DISCONNECTOR")
        ? cmdKind.endsWith("CLOSE")
        : Number(cmdValue);
    const resp = await fetch("/api/v1/scada/shield/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        applyIfAllowed: true,
        command: {
          commandId: `HMI-${Date.now()}`,
          kind: cmdKind,
          targetDeviceId: cmdDevice,
          value: parsedVal,
          operatorId: "control_room_op1",
          requestedAtMs: Date.now(),
          source: "HMI",
        },
      }),
    });
    const data = (await resp.json()) as SafetyVerdictResponse;
    if (resp.ok) {
      setVerdict(data.verdict);
      if (data.sld?.svg) setSldSvg(data.sld.svg);
    }
  }

  async function runWhatIf(nextDelta: number): Promise<void> {
    setDeltaMw(nextDelta);
    const resp = await fetch("/api/v1/scada/what-if", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ genId: "BESS_1", deltaPMw: nextDelta, horizonSteps: 6 }),
    });
    if (resp.ok) {
      setWhatIfResult(await resp.json());
    }
  }

  async function triggerAlarmFloodDemo(): Promise<void> {
    await fetch("/api/v1/scada/alarms/raise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        alarmId: "ALM-ROOT-1",
        tagId: "Bus1.TRIP",
        busId: "Bus1",
        priority: "CRITICAL",
        message: "Slack Bus 138kV Fault Trip",
      }),
    });
    await fetch("/api/v1/scada/alarms/raise", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        alarmId: "ALM-SYM-2",
        tagId: "Bus2.UV",
        busId: "Bus2",
        priority: "HIGH",
        message: "North Feeder Undervoltage",
      }),
    });
    const resp = await fetch("/api/v1/scada/alarms/collapse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await resp.json();
    setAlarms(data.alarms ?? []);
  }

  async function ackAlarm(alarmId: string): Promise<void> {
    const resp = await fetch(`/api/v1/scada/alarms/${encodeURIComponent(alarmId)}/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operatorId: "control_room_op1" }),
    });
    const data = await resp.json();
    setAlarms(data.alarms ?? []);
  }

  async function runCopilot(): Promise<void> {
    const resp = await fetch("/api/v1/scada/copilot/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: copilotPrompt, category: copilotCategory }),
    });
    if (resp.ok) {
      setCopilotOut(await resp.json());
    }
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#edf2f7",
        color: "#1a202c",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        padding: 16,
      }}
    >
      {/* ISA-101 Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          background: "#cbd5e0",
          padding: "12px 16px",
          borderRadius: 6,
          marginBottom: 16,
        }}
      >
        <div>
          <strong style={{ fontSize: 16 }}>ModelScript Electric Verified Cognitive SCADA</strong>
          <div style={{ fontSize: 12, color: "#2d3748" }}>{statusMessage}</div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            onClick={() => setMode(mode === "sidecar" ? "native" : "sidecar")}
            style={{
              padding: "6px 12px",
              background: "#4a5568",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              cursor: "pointer",
            }}
          >
            Mode: {mode === "sidecar" ? "Sidecar (OPC UA / Sparkplug B)" : "Native (DNP3 / IEC 61850)"}
          </button>
          <button
            type="button"
            onClick={() => void compilePreset()}
            style={{
              padding: "6px 12px",
              background: "#2d3748",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              cursor: "pointer",
            }}
          >
            Recompile Twin
          </button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 16 }}>
        {/* Left: ISA-101 SLD + Live VQT Tags */}
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ background: "#fff", border: "1px solid #cbd5e0", borderRadius: 6, padding: 12 }}>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>ISA-101 High-Performance Single-Line Diagram</div>
            {sldSvg ? (
              <div dangerouslySetInnerHTML={{ __html: sldSvg }} style={{ overflowX: "auto" }} />
            ) : (
              <div>Loading SLD...</div>
            )}
          </div>

          <div style={{ background: "#fff", border: "1px solid #cbd5e0", borderRadius: 6, padding: 12 }}>
            <div style={{ fontWeight: 700, marginBottom: 8 }}>Persistent ISA-95 Electric UNS (Live VQT)</div>
            <table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ textAlign: "left", borderBottom: "1px solid #cbd5e0" }}>
                  <th>Tag ID</th>
                  <th>Value</th>
                  <th>Quality</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(tagValues).map(([k, v]) => (
                  <tr key={k} style={{ borderBottom: "1px solid #edf2f7" }}>
                    <td style={{ padding: "4px 0" }}>{k}</td>
                    <td>{String(v.value)}</td>
                    <td style={{ color: v.quality === "GOOD" ? "#2f855a" : "#c53030" }}>{v.quality}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right: Tabbed Control Room Panels */}
        <div style={{ background: "#fff", border: "1px solid #cbd5e0", borderRadius: 6, padding: 12 }}>
          <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
            {(["sbo", "whatif", "alarms", "copilot"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setActiveTab(tab)}
                style={{
                  padding: "6px 10px",
                  borderRadius: 4,
                  border: "1px solid #a0aec0",
                  background: activeTab === tab ? "#2d3748" : "#edf2f7",
                  color: activeTab === tab ? "#fff" : "#1a202c",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                {tab === "sbo"
                  ? "Safety Shield SBO"
                  : tab === "whatif"
                    ? "What-If Slider"
                    : tab === "alarms"
                      ? "ISA-18.2 Alarms"
                      : "Zonotope Copilot"}
              </button>
            ))}
          </div>

          {activeTab === "sbo" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}>
              <label>
                Device:
                <select value={cmdDevice} onChange={(e) => setCmdDevice(e.target.value)} style={{ marginLeft: 8 }}>
                  {generators.map((g) => (
                    <option key={g.genId} value={g.genId}>
                      {g.genId} ({g.name})
                    </option>
                  ))}
                  {breakers.map((b) => (
                    <option key={b.deviceId} value={b.deviceId}>
                      {b.deviceId} ({b.kind})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Command:
                <select value={cmdKind} onChange={(e) => setCmdKind(e.target.value)} style={{ marginLeft: 8 }}>
                  <option value="SETPOINT_P_MW">SETPOINT_P_MW</option>
                  <option value="BREAKER_OPEN">BREAKER_OPEN</option>
                  <option value="BREAKER_CLOSE">BREAKER_CLOSE</option>
                  <option value="DISCONNECTOR_CLOSE">DISCONNECTOR_CLOSE</option>
                </select>
              </label>
              <label>
                Value (MW):
                <input
                  type="number"
                  value={cmdValue}
                  onChange={(e) => setCmdValue(e.target.value)}
                  style={{ marginLeft: 8, width: 90 }}
                />
              </label>
              <button
                type="button"
                onClick={() => void runShieldVerify()}
                style={{
                  padding: "8px 12px",
                  background: "#2b6cb0",
                  color: "#fff",
                  border: "none",
                  borderRadius: 4,
                  cursor: "pointer",
                }}
              >
                Verify via Formal Safety Shield &amp; Mint Ed25519 SBO Token
              </button>

              {verdict && (
                <div
                  style={{
                    padding: 10,
                    background: verdict.allowed ? "#f0fff4" : "#fff5f5",
                    border: `1px solid ${verdict.allowed ? "#68d391" : "#fc8181"}`,
                    borderRadius: 4,
                  }}
                >
                  <strong>
                    {verdict.allowed ? "ALLOWED (Signed SBO Token)" : `BLOCKED (${verdict.blockedByStage})`}
                  </strong>
                  <div style={{ marginTop: 4 }}>{verdict.reason}</div>
                  {verdict.recommendedSafeSetpoint !== undefined && (
                    <div style={{ marginTop: 4, fontWeight: 700 }}>
                      CBF Safe Projected Setpoint: {verdict.recommendedSafeSetpoint} MW
                    </div>
                  )}
                  {verdict.token && <div style={{ marginTop: 4 }}>Token: {verdict.token.tokenId}</div>}
                  <ul style={{ marginTop: 8, paddingLeft: 16 }}>
                    {verdict.stages.map((s) => (
                      <li key={s.stage}>
                        {s.stage}: {s.passed ? "PASS" : "FAIL"} ({s.latencyMs} ms) — {s.summary}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {activeTab === "whatif" && (
            <div style={{ fontSize: 12 }}>
              <label>
                BESS_1 Dispatch Delta: <strong>{deltaMw >= 0 ? `+${deltaMw}` : deltaMw} MW</strong>
                <input
                  type="range"
                  min={-25}
                  max={25}
                  step={1}
                  value={deltaMw}
                  onChange={(e) => void runWhatIf(Number(e.target.value))}
                  style={{ width: "100%", marginTop: 8 }}
                />
              </label>
              {whatIfResult && (
                <div style={{ marginTop: 10 }}>
                  <div>Evaluated in {whatIfResult.evaluationLatencyMs} ms</div>
                  {buses.map((b) => {
                    const v = whatIfResult.busVoltagesPu[b.busId];
                    return (
                      <div key={b.busId} style={{ marginTop: 4 }}>
                        {b.busId}: {v?.nominal[0]} pu (band [{v?.lowerBound[0]}, {v?.upperBound[0]}])
                      </div>
                    );
                  })}
                  <div style={{ marginTop: 8, fontWeight: 700 }}>Branch Loading %</div>
                  {Object.entries(whatIfResult.branchLoadingPercent).map(([br, pct]) => (
                    <div key={br}>
                      {br}: {pct}%
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === "alarms" && (
            <div style={{ fontSize: 12 }}>
              <button
                type="button"
                onClick={() => void triggerAlarmFloodDemo()}
                style={{
                  padding: "6px 10px",
                  background: "#c53030",
                  color: "#fff",
                  border: "none",
                  borderRadius: 4,
                  cursor: "pointer",
                  marginBottom: 10,
                }}
              >
                Simulate Fault &amp; Run Causal Flood Collapse
              </button>
              {alarms.map((a) => (
                <div
                  key={a.alarmId}
                  style={{
                    padding: 8,
                    marginBottom: 6,
                    background: a.state === "SUPPRESSED" ? "#edf2f7" : "#fff5f5",
                    border: "1px solid #feb2b2",
                    borderRadius: 4,
                  }}
                >
                  <div>
                    <strong>
                      [{a.priority}] {a.alarmId}
                    </strong>{" "}
                    — {a.state}
                  </div>
                  <div>{a.message}</div>
                  {a.state === "UNACK_ACTIVE" && (
                    <button type="button" onClick={() => void ackAlarm(a.alarmId)} style={{ marginTop: 4 }}>
                      Acknowledge
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {activeTab === "copilot" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 12 }}>
              <select
                value={copilotCategory}
                onChange={(e) => setCopilotCategory(e.target.value as "status" | "contingency" | "switching" | "fault")}
              >
                <option value="status">Routine Status (m = 0)</option>
                <option value="contingency">Contingency (m = 16)</option>
                <option value="switching">Switching Order (m = 32)</option>
                <option value="fault">Emergency Fault (m = 32)</option>
              </select>
              <textarea rows={3} value={copilotPrompt} onChange={(e) => setCopilotPrompt(e.target.value)} />
              <button
                type="button"
                onClick={() => void runCopilot()}
                style={{
                  padding: "8px 12px",
                  background: "#2d3748",
                  color: "#fff",
                  border: "none",
                  borderRadius: 4,
                  cursor: "pointer",
                }}
              >
                Query Air-Gapped Dynamic-m Zonotope Copilot
              </button>
              {copilotOut && (
                <div style={{ padding: 10, background: "#f7fafc", border: "1px solid #cbd5e0", borderRadius: 4 }}>
                  <div>
                    <strong>Compute Dial m = {copilotOut.computeDialM}</strong> | Epistemic Spread Δ ={" "}
                    {copilotOut.maxSpread}
                  </div>
                  <div style={{ marginTop: 4 }}>{copilotOut.answerSummary}</div>
                  {copilotOut.citations.length > 0 && (
                    <ul style={{ marginTop: 6, paddingLeft: 16 }}>
                      {copilotOut.citations.map((c) => (
                        <li key={c.chunkId}>{c.content}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
