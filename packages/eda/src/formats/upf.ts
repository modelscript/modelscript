// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * IEEE 1801 Unified Power Format (UPF) Parser, Serializer, and
 * Low-Power Crossing Verification Engine (isolation, level-shifters, retention, supply connectivity).
 */

export interface UpfPowerDomain {
  name: string;
  elements: string[];
  primaryPowerNet?: string;
  primaryGroundNet?: string;
  switchable?: boolean;
  nominalVoltage?: number;
}

export interface UpfSupplyPort {
  name: string;
  domain: string;
  direction: "in" | "out" | "inout";
}

export interface UpfSupplyNet {
  name: string;
  domain: string;
  connectedPorts: string[];
  voltage?: number;
}

export interface UpfPowerSwitch {
  name: string;
  domain: string;
  inputSupplyPort?: string;
  outputSupplyPort?: string;
  controlPort?: string;
}

export interface UpfIsolationStrategy {
  name: string;
  domain: string;
  isolationPowerNet?: string;
  isolationGroundNet?: string;
  clampValue?: string;
  appliesTo: "inputs" | "outputs" | "both";
  isolationSignal?: string;
}

export interface UpfLevelShifterStrategy {
  name: string;
  domain: string;
  appliesTo: "inputs" | "outputs" | "both";
  rule?: "low_to_high" | "high_to_low" | "both";
  location?: "self" | "parent" | "fanout";
}

export interface UpfRetentionStrategy {
  name: string;
  domain: string;
  retentionPowerNet?: string;
  saveSignal?: string;
  restoreSignal?: string;
}

export interface UpfPstState {
  stateName: string;
  voltages: Record<string, string | number>;
}

export interface UpfPowerIntent {
  upfVersion: string;
  domains: UpfPowerDomain[];
  supplyPorts: UpfSupplyPort[];
  supplyNets: UpfSupplyNet[];
  powerSwitches: UpfPowerSwitch[];
  isolations: UpfIsolationStrategy[];
  levelShifters: UpfLevelShifterStrategy[];
  retentions: UpfRetentionStrategy[];
  pstStates: UpfPstState[];
}

export interface PowerDomainCrossing {
  sourceDomain: string;
  sinkDomain: string;
  signal: string;
}

export interface UpfVerificationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  domain?: string;
}

export interface UpfVerificationResult {
  valid: boolean;
  issues: UpfVerificationIssue[];
}

function tokenizeUpfLine(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    const ch = line[i]!;
    if (ch === "{" || ch === '"') {
      const close = ch === "{" ? "}" : '"';
      i++;
      const start = i;
      while (i < line.length && line[i] !== close) i++;
      tokens.push(line.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < line.length && !/\s/.test(line[i]!)) i++;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

function getOpt(tokens: string[], flag: string): string | undefined {
  const idx = tokens.indexOf(flag);
  return idx >= 0 && idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
}

export function parseUpf(source: string): UpfPowerIntent {
  const lines = source
    .replace(/\r\n/g, "\n")
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.replace(/#.*$/, "").trim())
    .filter(Boolean);

  const intent: UpfPowerIntent = {
    upfVersion: "2.1",
    domains: [],
    supplyPorts: [],
    supplyNets: [],
    powerSwitches: [],
    isolations: [],
    levelShifters: [],
    retentions: [],
    pstStates: [],
  };

  const domainMap = new Map<string, UpfPowerDomain>();
  const netMap = new Map<string, UpfSupplyNet>();
  const pstSupplies: string[] = [];

  for (const line of lines) {
    const t = tokenizeUpfLine(line);
    const cmd = t[0];
    if (!cmd) continue;

    if (cmd === "upf_version" && t[1]) {
      intent.upfVersion = t[1];
    } else if (cmd === "create_power_domain" && t[1]) {
      const elems = (getOpt(t, "-elements") ?? "").split(/\s+/).filter(Boolean);
      const dom: UpfPowerDomain = { name: t[1], elements: elems };
      domainMap.set(dom.name, dom);
      intent.domains.push(dom);
    } else if (cmd === "create_supply_port" && t[1]) {
      const dir = (getOpt(t, "-direction") ?? "in") as UpfSupplyPort["direction"];
      const dom = getOpt(t, "-domain") ?? intent.domains[0]?.name ?? "TOP";
      intent.supplyPorts.push({ name: t[1], domain: dom, direction: dir });
    } else if (cmd === "create_supply_net" && t[1]) {
      const dom = getOpt(t, "-domain") ?? intent.domains[0]?.name ?? "TOP";
      const net: UpfSupplyNet = { name: t[1], domain: dom, connectedPorts: [] };
      netMap.set(net.name, net);
      intent.supplyNets.push(net);
    } else if (cmd === "connect_supply_net" && t[1]) {
      const net = netMap.get(t[1]);
      const portsRaw = getOpt(t, "-ports") ?? "";
      const ports = portsRaw.split(/\s+/).filter(Boolean);
      if (net) net.connectedPorts.push(...ports);
    } else if (cmd === "set_domain_supply_net" && t[1]) {
      const dom = domainMap.get(t[1]);
      const pwr = getOpt(t, "-primary_power_net");
      const gnd = getOpt(t, "-primary_ground_net");
      if (dom) {
        if (pwr) dom.primaryPowerNet = pwr;
        if (gnd) dom.primaryGroundNet = gnd;
      }
    } else if (cmd === "create_power_switch" && t[1]) {
      const domName = getOpt(t, "-domain") ?? "";
      const dom = domainMap.get(domName);
      if (dom) dom.switchable = true;
      const inPort = getOpt(t, "-input_supply_port")?.split(/\s+/).pop();
      const outPort = getOpt(t, "-output_supply_port")?.split(/\s+/).pop();
      const ctrlPort = getOpt(t, "-control_port")?.split(/\s+/).pop();
      intent.powerSwitches.push({
        name: t[1],
        domain: domName,
        ...(inPort ? { inputSupplyPort: inPort } : {}),
        ...(outPort ? { outputSupplyPort: outPort } : {}),
        ...(ctrlPort ? { controlPort: ctrlPort } : {}),
      });
    } else if (cmd === "set_isolation" && t[1]) {
      const dom = getOpt(t, "-domain") ?? "";
      const pwr = getOpt(t, "-isolation_power_net");
      const gnd = getOpt(t, "-isolation_ground_net");
      const clamp = getOpt(t, "-clamp_value");
      const applies = (getOpt(t, "-applies_to") ?? "outputs") as UpfIsolationStrategy["appliesTo"];
      const isoSig = getOpt(t, "-isolation_signal");
      intent.isolations.push({
        name: t[1],
        domain: dom,
        ...(pwr ? { isolationPowerNet: pwr } : {}),
        ...(gnd ? { isolationGroundNet: gnd } : {}),
        ...(clamp ? { clampValue: clamp } : {}),
        appliesTo: applies,
        ...(isoSig ? { isolationSignal: isoSig } : {}),
      });
    } else if (cmd === "set_level_shifter" && t[1]) {
      const dom = getOpt(t, "-domain") ?? "";
      const applies = (getOpt(t, "-applies_to") ?? "outputs") as UpfLevelShifterStrategy["appliesTo"];
      const rule = getOpt(t, "-rule") as UpfLevelShifterStrategy["rule"] | undefined;
      const loc = getOpt(t, "-location") as UpfLevelShifterStrategy["location"] | undefined;
      intent.levelShifters.push({
        name: t[1],
        domain: dom,
        appliesTo: applies,
        ...(rule ? { rule } : {}),
        ...(loc ? { location: loc } : {}),
      });
    } else if (cmd === "set_retention" && t[1]) {
      const dom = getOpt(t, "-domain") ?? "";
      const rNet = getOpt(t, "-retention_power_net");
      const save = getOpt(t, "-save_signal");
      const restore = getOpt(t, "-restore_signal");
      intent.retentions.push({
        name: t[1],
        domain: dom,
        ...(rNet ? { retentionPowerNet: rNet } : {}),
        ...(save ? { saveSignal: save } : {}),
        ...(restore ? { restoreSignal: restore } : {}),
      });
    } else if (cmd === "add_power_state") {
      const netName = t[1];
      const stateFlag = getOpt(t, "-state");
      const simState = getOpt(t, "-supply_expr");
      const voltMatch = /([0-9]+(?:\.[0-9]+)?)/.exec(stateFlag ?? simState ?? "");
      if (netName && voltMatch) {
        const net = netMap.get(netName);
        if (net) net.voltage = Number(voltMatch[1]);
        const dom = intent.domains.find((d) => d.primaryPowerNet === netName);
        if (dom && dom.nominalVoltage === undefined) dom.nominalVoltage = Number(voltMatch[1]);
      }
    } else if (cmd === "create_pst" && t[1]) {
      pstSupplies.length = 0;
      const sup = (getOpt(t, "-supplies") ?? "").split(/\s+/).filter(Boolean);
      pstSupplies.push(...sup);
    } else if (cmd === "add_pst_state" && t[1]) {
      const vals = (getOpt(t, "-state") ?? "").split(/\s+/).filter(Boolean);
      const voltages: Record<string, string | number> = {};
      pstSupplies.forEach((s, idx) => {
        if (vals[idx] !== undefined) voltages[s] = vals[idx]!;
      });
      intent.pstStates.push({ stateName: t[1], voltages });
    }
  }

  // Infer nominal voltages from domain switch / net names if needed
  for (const dom of intent.domains) {
    if (dom.nominalVoltage === undefined && dom.primaryPowerNet) {
      const net = netMap.get(dom.primaryPowerNet);
      if (net?.voltage !== undefined) dom.nominalVoltage = net.voltage;
    }
  }

  return intent;
}

export function serializeUpf(intent: UpfPowerIntent): string {
  const lines: string[] = [`upf_version ${intent.upfVersion}`, ""];
  for (const d of intent.domains) {
    lines.push(
      d.elements.length > 0
        ? `create_power_domain ${d.name} -elements {${d.elements.join(" ")}}`
        : `create_power_domain ${d.name}`,
    );
  }
  for (const p of intent.supplyPorts) {
    lines.push(`create_supply_port ${p.name} -domain ${p.domain} -direction ${p.direction}`);
  }
  for (const n of intent.supplyNets) {
    lines.push(`create_supply_net ${n.name} -domain ${n.domain}`);
    if (n.connectedPorts.length > 0) {
      lines.push(`connect_supply_net ${n.name} -ports {${n.connectedPorts.join(" ")}}`);
    }
  }
  for (const d of intent.domains) {
    if (d.primaryPowerNet || d.primaryGroundNet) {
      lines.push(
        `set_domain_supply_net ${d.name}${d.primaryPowerNet ? ` -primary_power_net ${d.primaryPowerNet}` : ""}${d.primaryGroundNet ? ` -primary_ground_net ${d.primaryGroundNet}` : ""}`,
      );
    }
  }
  for (const sw of intent.powerSwitches) {
    lines.push(
      `create_power_switch ${sw.name} -domain ${sw.domain}${sw.inputSupplyPort ? ` -input_supply_port ${sw.inputSupplyPort}` : ""}${sw.outputSupplyPort ? ` -output_supply_port ${sw.outputSupplyPort}` : ""}${sw.controlPort ? ` -control_port ${sw.controlPort}` : ""}`,
    );
  }
  for (const iso of intent.isolations) {
    lines.push(
      `set_isolation ${iso.name} -domain ${iso.domain} -applies_to ${iso.appliesTo}${iso.clampValue ? ` -clamp_value ${iso.clampValue}` : ""}${iso.isolationPowerNet ? ` -isolation_power_net ${iso.isolationPowerNet}` : ""}${iso.isolationGroundNet ? ` -isolation_ground_net ${iso.isolationGroundNet}` : ""}${iso.isolationSignal ? ` -isolation_signal ${iso.isolationSignal}` : ""}`,
    );
  }
  for (const ls of intent.levelShifters) {
    lines.push(
      `set_level_shifter ${ls.name} -domain ${ls.domain} -applies_to ${ls.appliesTo}${ls.rule ? ` -rule ${ls.rule}` : ""}${ls.location ? ` -location ${ls.location}` : ""}`,
    );
  }
  for (const ret of intent.retentions) {
    lines.push(
      `set_retention ${ret.name} -domain ${ret.domain}${ret.retentionPowerNet ? ` -retention_power_net ${ret.retentionPowerNet}` : ""}`,
    );
  }
  return lines.join("\n") + "\n";
}

export function verifyUpfPowerIntent(
  intent: UpfPowerIntent,
  crossings: readonly PowerDomainCrossing[] = [],
): UpfVerificationResult {
  const issues: UpfVerificationIssue[] = [];
  const domMap = new Map<string, UpfPowerDomain>();
  for (const d of intent.domains) domMap.set(d.name, d);
  const netSet = new Set(intent.supplyNets.map((n) => n.name));

  for (const d of intent.domains) {
    if (!d.primaryPowerNet) {
      issues.push({
        severity: "error",
        code: "UPF_NO_PRIMARY_POWER",
        domain: d.name,
        message: `Domain '${d.name}' has no primary_power_net.`,
      });
    } else if (!netSet.has(d.primaryPowerNet)) {
      issues.push({
        severity: "error",
        code: "UPF_MISSING_NET",
        domain: d.name,
        message: `Domain '${d.name}' primary_power_net '${d.primaryPowerNet}' is undeclared.`,
      });
    }
  }

  for (const net of intent.supplyNets) {
    const drivenBySwitch = intent.powerSwitches.some(
      (sw) => sw.outputSupplyPort && net.connectedPorts.includes(sw.outputSupplyPort),
    );
    if (net.connectedPorts.length === 0 && !drivenBySwitch) {
      issues.push({
        severity: "warning",
        code: "UPF_UNCONNECTED_NET",
        domain: net.domain,
        message: `Supply net '${net.name}' has no connected supply ports.`,
      });
    }
  }

  for (const cross of crossings) {
    const src = domMap.get(cross.sourceDomain);
    const dst = domMap.get(cross.sinkDomain);
    if (!src || !dst) continue;

    // 1. Isolation check: switchable source driving non-switchable (or different) sink
    if (src.switchable && !dst.switchable) {
      const hasIso =
        intent.isolations.some((i) => i.domain === src.name && (i.appliesTo === "outputs" || i.appliesTo === "both")) ||
        intent.isolations.some((i) => i.domain === dst.name && (i.appliesTo === "inputs" || i.appliesTo === "both"));
      if (!hasIso) {
        issues.push({
          severity: "error",
          code: "UPF_MISSING_ISOLATION",
          domain: src.name,
          message: `Signal '${cross.signal}' crosses from switchable domain '${src.name}' to always-on domain '${dst.name}' without isolation strategy.`,
        });
      }
    }

    // 2. Level shifter check: distinct nominal voltages
    if (
      src.nominalVoltage !== undefined &&
      dst.nominalVoltage !== undefined &&
      Math.abs(src.nominalVoltage - dst.nominalVoltage) > 1e-3
    ) {
      const hasLs =
        intent.levelShifters.some(
          (l) => l.domain === src.name && (l.appliesTo === "outputs" || l.appliesTo === "both"),
        ) ||
        intent.levelShifters.some((l) => l.domain === dst.name && (l.appliesTo === "inputs" || l.appliesTo === "both"));
      if (!hasLs) {
        issues.push({
          severity: "error",
          code: "UPF_MISSING_LEVEL_SHIFTER",
          domain: dst.name,
          message: `Signal '${cross.signal}' crosses voltage domains (${src.name}@${src.nominalVoltage}V -> ${dst.name}@${dst.nominalVoltage}V) without level shifter.`,
        });
      }
    }
  }

  return { valid: !issues.some((i) => i.severity === "error"), issues };
}
