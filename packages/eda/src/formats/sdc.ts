// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Synopsys Design Constraints (`.sdc`) Parser & Generator.
 */

export interface SdcClockDef {
  name: string;
  port: string;
  periodNs: number;
  waveform?: [number, number] | undefined;
}

export interface SdcConstraints {
  clocks: SdcClockDef[];
  clockUncertaintyNs: number;
  inputDelaysNs: Record<string, number>;
  outputDelaysNs: Record<string, number>;
  falsePaths: Array<{ from?: string | undefined; to?: string | undefined }>;
  multicyclePaths: Array<{ from?: string | undefined; to?: string | undefined; cycles: number }>;
}

/**
 * Parses Synopsys Design Constraints (`.sdc`) text.
 */
export function parseSdc(text: string): SdcConstraints {
  const clocks: SdcClockDef[] = [];
  let clockUncertaintyNs = 0.05;
  const inputDelaysNs: Record<string, number> = {};
  const outputDelaysNs: Record<string, number> = {};
  const falsePaths: Array<{ from?: string | undefined; to?: string | undefined }> = [];
  const multicyclePaths: Array<{ from?: string | undefined; to?: string | undefined; cycles: number }> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    if (line.startsWith("create_clock")) {
      const periodM = /-period\s+([0-9.]+)/.exec(line);
      const nameM = /-name\s+(\S+)/.exec(line);
      const portM = /\[get_ports\s+([^\]]+)\]|(\S+)\s*$/.exec(line);
      const periodNs = periodM ? Number.parseFloat(periodM[1]!) : 10.0;
      const port = (portM?.[1] ?? portM?.[2] ?? "clk").replace(/[{}"[\]]/g, "").trim();
      clocks.push({
        name: nameM?.[1] ?? port,
        port,
        periodNs,
        waveform: [0, periodNs * 0.5],
      });
    } else if (line.startsWith("set_clock_uncertainty")) {
      const valM = /set_clock_uncertainty\s+(?:-\w+\s+)*([0-9.]+)/.exec(line);
      if (valM) clockUncertaintyNs = Number.parseFloat(valM[1]!);
    } else if (line.startsWith("set_input_delay")) {
      const valM = /set_input_delay\s+(?:-clock\s+\S+\s+)?([0-9.]+)/.exec(line);
      const portM = /\[get_ports\s+([^\]]+)\]|(\S+)\s*$/.exec(line);
      if (valM && portM) {
        const port = (portM[1] ?? portM[2] ?? "*").trim();
        inputDelaysNs[port] = Number.parseFloat(valM[1]!);
      }
    } else if (line.startsWith("set_output_delay")) {
      const valM = /set_output_delay\s+(?:-clock\s+\S+\s+)?([0-9.]+)/.exec(line);
      const portM = /\[get_ports\s+([^\]]+)\]|(\S+)\s*$/.exec(line);
      if (valM && portM) {
        const port = (portM[1] ?? portM[2] ?? "*").trim();
        outputDelaysNs[port] = Number.parseFloat(valM[1]!);
      }
    } else if (line.startsWith("set_false_path")) {
      const fromM = /-from\s+(\S+)/.exec(line);
      const toM = /-to\s+(\S+)/.exec(line);
      falsePaths.push({ from: fromM?.[1], to: toM?.[1] });
    } else if (line.startsWith("set_multicycle_path")) {
      const cycM = /set_multicycle_path\s+(?:-\w+\s+)*([0-9]+)/.exec(line);
      const fromM = /-from\s+(\S+)/.exec(line);
      const toM = /-to\s+(\S+)/.exec(line);
      multicyclePaths.push({ from: fromM?.[1], to: toM?.[1], cycles: cycM ? Number.parseInt(cycM[1]!, 10) : 2 });
    }
  }

  return { clocks, clockUncertaintyNs, inputDelaysNs, outputDelaysNs, falsePaths, multicyclePaths };
}

/**
 * Exports `SdcConstraints` into standard `.sdc` format.
 */
export function exportSdc(sdc: SdcConstraints): string {
  const lines: string[] = [];
  for (const clk of sdc.clocks) {
    const half = (clk.periodNs * 0.5).toFixed(3);
    lines.push(
      `create_clock -name ${clk.name} -period ${clk.periodNs.toFixed(3)} -waveform {0 ${half}} [get_ports ${clk.port}]`,
    );
  }
  lines.push(`set_clock_uncertainty ${sdc.clockUncertaintyNs.toFixed(3)} [all_clocks]`);
  for (const [port, d] of Object.entries(sdc.inputDelaysNs)) {
    lines.push(`set_input_delay ${d.toFixed(3)} [get_ports ${port}]`);
  }
  for (const [port, d] of Object.entries(sdc.outputDelaysNs)) {
    lines.push(`set_output_delay ${d.toFixed(3)} [get_ports ${port}]`);
  }
  return lines.join("\n") + "\n";
}
