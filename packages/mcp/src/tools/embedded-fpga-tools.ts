// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  VivadoTclSession,
  parseVivadoTimingReport,
  parseVivadoUtilizationReport,
  type TclEvalResult,
  type TclSessionTransportFactory,
  type TclToolKind,
} from "@modelscript/eda";
import {
  EmbeddedDebugProbe,
  type DebugProbeBackend,
  type DebugProbeTarget,
  type DebugProbeTransportFactory,
} from "@modelscript/exchange";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, resolveSourceOrWorkspaceFile, resolveWorkspacePath } from "./shared.js";

interface ProbeSessionEntry {
  readonly sessionId: string;
  readonly probe: EmbeddedDebugProbe;
}

interface FpgaSessionEntry {
  readonly sessionId: string;
  readonly session: VivadoTclSession;
}

const probeSessions = new Map<string, ProbeSessionEntry>();
const fpgaSessions = new Map<string, FpgaSessionEntry>();

let testEmbeddedProbeTransportFactory: DebugProbeTransportFactory | undefined;
let testVivadoTransportFactory: TclSessionTransportFactory | undefined;

/**
 * Allows unit tests to inject an in-process mock GDB-RSP/probe transport factory
 * without opening TCP sockets. Pass `undefined` to restore default TCP transport.
 */
export function setEmbeddedProbeTransportFactoryForTests(factory: DebugProbeTransportFactory | undefined): void {
  testEmbeddedProbeTransportFactory = factory;
}

/**
 * Allows unit tests to inject an in-process mock Tcl transport factory
 * without spawning external `vivado`/`quartus_sh` binaries. Pass `undefined` to restore default.
 */
export function setVivadoTransportFactoryForTests(factory: TclSessionTransportFactory | undefined): void {
  testVivadoTransportFactory = factory;
}

function requireProbeSession(sessionId = "default"): ProbeSessionEntry {
  const entry = probeSessions.get(sessionId);
  if (!entry || !entry.probe.isConnected()) {
    throw new Error(`No active embedded debug probe session '${sessionId}'. Call 'embedded_probe_connect' first.`);
  }
  return entry;
}

function parseNumericAddress(addr: number | string): number {
  if (typeof addr === "number") return addr;
  const trimmed = addr.trim();
  const parsed = /^0x[0-9a-fA-F]+$/.test(trimmed) ? Number.parseInt(trimmed.slice(2), 16) : Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    throw new Error(`Invalid address '${addr}'.`);
  }
  return parsed;
}

function resolveFirmwareInput(imagePathOrHex: string): string {
  const trimmed = imagePathOrHex.trim();
  if (trimmed.startsWith(":")) {
    return trimmed;
  }
  const bareHex = trimmed.replace(/^0x/i, "").replace(/[\s_]+/g, "");
  if (bareHex.length > 0 && bareHex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(bareHex)) {
    return trimmed;
  }
  return resolveWorkspacePath(trimmed);
}

/**
 * Registers Embedded Debug Probe (`probe-rs` / OpenOCD / GDB-RSP) and
 * FPGA (`vivado` / `quartus` Tcl + timing/utilization report parser) MCP tools.
 */
export function registerEmbeddedFpgaTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "embedded_probe_connect",
    "Connects an embedded debug probe session (probe-rs, OpenOCD, or GDB-RSP over TCP/injectable transport) and optionally halts the target.",
    {
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
      backend: z.enum(["probe-rs", "openocd", "gdb-rsp"]).optional().describe("Probe backend (default: 'gdb-rsp')"),
      host: z.string().optional().describe("GDB-RSP host (default: '127.0.0.1')"),
      port: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .optional()
        .describe("GDB-RSP port (default: 1337 for probe-rs, 3333 otherwise)"),
      chip: z.string().optional().describe("Target MCU/SoC identifier (e.g. 'STM32F407VG', 'nRF52840_xxAA')"),
      protocol: z.enum(["swd", "jtag"]).optional().describe("Debug wire protocol (default: 'swd')"),
      speedKhz: z.number().int().positive().optional().describe("SWD/JTAG clock speed in kHz"),
      rttControlBlockAddr: z
        .union([z.number().int().nonnegative(), z.string()])
        .optional()
        .describe("Optional SEGGER RTT control block address in target SRAM"),
      timeoutMs: z.number().int().positive().optional().describe("Connection/command timeout in ms (default: 5000)"),
      haltOnConnect: z.boolean().optional().describe("If true, queries/halts the target immediately after connecting"),
    },
    withSandbox("embedded_probe_connect", async (args) => {
      try {
        const sessionId = args.sessionId?.trim() || "default";
        const prev = probeSessions.get(sessionId);
        if (prev) {
          prev.probe.disconnect();
          probeSessions.delete(sessionId);
        }

        const probe = new EmbeddedDebugProbe({
          transportFactory: testEmbeddedProbeTransportFactory,
          defaultTimeoutMs: args.timeoutMs ?? 5000,
        });

        const target: DebugProbeTarget = {
          backend: args.backend as DebugProbeBackend | undefined,
          host: args.host,
          port: args.port,
          chip: args.chip,
          protocol: args.protocol,
          speedKhz: args.speedKhz,
          rttControlBlockAddr:
            args.rttControlBlockAddr !== undefined ? parseNumericAddress(args.rttControlBlockAddr) : undefined,
          timeoutMs: args.timeoutMs,
        };

        const info = await probe.connect(target, args.timeoutMs);
        const haltReply = args.haltOnConnect ? await probe.halt(args.timeoutMs) : undefined;
        probeSessions.set(sessionId, { sessionId, probe });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  sessionId,
                  ...info,
                  ...(haltReply ? { haltReply } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `embedded_probe_connect error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "embedded_probe_flash",
    "Flashes a firmware image (workspace .hex/.elf/.bin path, inline Intel HEX, or raw hex) onto the connected debug probe target.",
    {
      imagePathOrHex: z
        .string()
        .describe("Workspace-relative firmware path (.hex/.elf/.bin), inline Intel HEX, or raw hex"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
      baseAddress: z
        .union([z.number().int().nonnegative(), z.string()])
        .optional()
        .describe("Base flash address for raw .bin or raw hex payloads (default: 0x08000000)"),
      dryRun: z
        .boolean()
        .optional()
        .describe("If true, validates/hashes firmware without writing to target (default: false)"),
      verify: z.boolean().optional().describe("If true, reads back written flash segments and verifies byte equality"),
      resetAfterFlash: z.boolean().optional().describe("If true, resets target after flashing"),
      useVFlash: z
        .boolean()
        .optional()
        .describe("Prefer GDB vFlashErase/vFlashWrite over memory writes (default: true)"),
    },
    withSandbox("embedded_probe_flash", async (args) => {
      try {
        const dryRun = args.dryRun ?? false;
        const sessionId = args.sessionId?.trim() || "default";
        const resolvedImage = resolveFirmwareInput(args.imagePathOrHex);
        const baseAddress = args.baseAddress !== undefined ? parseNumericAddress(args.baseAddress) : undefined;

        const probe = dryRun
          ? (probeSessions.get(sessionId)?.probe ?? new EmbeddedDebugProbe())
          : requireProbeSession(sessionId).probe;

        const result = await probe.flashFirmware(resolvedImage, {
          baseAddress,
          dryRun,
          verify: args.verify,
          resetAfterFlash: args.resetAfterFlash,
          useVFlash: args.useVFlash,
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ sessionId, ...result }, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `embedded_probe_flash error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "embedded_probe_memory",
    "Reads or writes target memory, dumps CPU registers, or controls halt/resume/reset/breakpoints on an active debug probe session.",
    {
      operation: z
        .enum([
          "read",
          "write",
          "registers",
          "read_memory",
          "write_memory",
          "read_registers",
          "halt",
          "resume",
          "reset",
          "set_breakpoint",
          "remove_breakpoint",
        ])
        .describe("Debug probe memory/register/control operation"),
      address: z
        .union([z.number().int().nonnegative(), z.string()])
        .optional()
        .describe("Target address (integer or 0x-prefixed hex) for read/write/breakpoint operations"),
      length: z.number().int().positive().max(65536).optional().describe("Byte length to read (default: 64)"),
      hexBytes: z.string().optional().describe("Hex byte payload for write operations"),
      hardwareBreakpoint: z
        .boolean()
        .optional()
        .describe("Use hardware breakpoint (Z1/z1) when setting/removing breakpoints"),
      haltAfterReset: z.boolean().optional().describe("Halt CPU after reset (default: true)"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
    },
    withSandbox("embedded_probe_memory", async (args) => {
      try {
        const { sessionId, probe } = requireProbeSession(args.sessionId?.trim() || "default");
        const op = args.operation;

        let payload: Record<string, unknown>;
        if (op === "read" || op === "read_memory") {
          if (args.address === undefined) {
            throw new Error("'address' is required for memory read operation.");
          }
          const res = await probe.readMemory(args.address, args.length ?? 64);
          payload = {
            sessionId,
            operation: "read",
            address: res.address,
            addressHex: res.addressHex,
            length: res.length,
            hex: res.hex,
          };
        } else if (op === "write" || op === "write_memory") {
          if (args.address === undefined || !args.hexBytes) {
            throw new Error("'address' and 'hexBytes' are required for memory write operation.");
          }
          const res = await probe.writeMemory(args.address, args.hexBytes);
          payload = { sessionId, operation: "write", ...res };
        } else if (op === "registers" || op === "read_registers") {
          const res = await probe.readRegisters();
          payload = { sessionId, operation: "registers", ...res };
        } else if (op === "halt") {
          const res = await probe.halt();
          payload = { sessionId, operation: "halt", ...res };
        } else if (op === "resume") {
          const res = await probe.resume();
          payload = { sessionId, operation: "resume", ...res };
        } else if (op === "reset") {
          const res = await probe.reset({ haltAfterReset: args.haltAfterReset });
          payload = { sessionId, operation: "reset", ...res };
        } else if (op === "set_breakpoint") {
          if (args.address === undefined) {
            throw new Error("'address' is required for set_breakpoint operation.");
          }
          const res = await probe.setBreakpoint(args.address, { hardware: args.hardwareBreakpoint });
          payload = { sessionId, operation: "set_breakpoint", ...res };
        } else {
          if (args.address === undefined) {
            throw new Error("'address' is required for remove_breakpoint operation.");
          }
          const res = await probe.removeBreakpoint(args.address, { hardware: args.hardwareBreakpoint });
          payload = { sessionId, operation: "remove_breakpoint", ...res };
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `embedded_probe_memory error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "embedded_probe_rtt",
    "Reads Real-Time Transfer (SEGGER RTT) log channel bytes and UTF-8 text from an active debug probe session.",
    {
      channel: z.number().int().nonnegative().optional().describe("RTT up-channel index (default: 0)"),
      maxBytes: z.number().int().positive().max(65536).optional().describe("Maximum bytes to read (default: 4096)"),
      controlBlockAddr: z
        .union([z.number().int().nonnegative(), z.string()])
        .optional()
        .describe("Optional RTT control block address in SRAM (overrides connection setting)"),
      sessionId: z.string().optional().describe("Session identifier (default: 'default')"),
    },
    withSandbox("embedded_probe_rtt", async (args) => {
      try {
        const { sessionId, probe } = requireProbeSession(args.sessionId?.trim() || "default");
        const res = await probe.readRttChannel(args.channel ?? 0, args.maxBytes ?? 4096, {
          controlBlockAddr: args.controlBlockAddr,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  sessionId,
                  channel: res.channel,
                  byteCount: res.byteCount,
                  text: res.text,
                  hex: res.hex,
                  source: res.source,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `embedded_probe_rtt error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "fpga_vivado_run",
    "Controls a persistent Vivado or Quartus Tcl session: opens .xpr/.qpf projects, runs synthesis, implementation, bitstream generation, or custom Tcl scripts.",
    {
      action: z
        .enum(["open", "synth", "impl", "bitstream", "tcl", "full_flow", "close"])
        .describe("FPGA Tcl flow action"),
      sessionId: z.string().optional().describe("Persistent Tcl session ID (default: 'default')"),
      tool: z.enum(["vivado", "quartus"]).optional().describe("EDA FPGA tool backend (default: 'vivado')"),
      projectPath: z.string().optional().describe("Workspace-relative .xpr / .qpf project file path"),
      bitstreamPath: z.string().optional().describe("Workspace-relative output .bit path (default: 'build/top.bit')"),
      tclScript: z.string().optional().describe("Custom Tcl script when action is 'tcl'"),
      jobs: z.number().int().min(1).max(128).optional().describe("Parallel worker jobs for synth/impl (default: 4)"),
      timeoutMs: z.number().int().positive().optional().describe("Tcl evaluation timeout in ms"),
      closeAfter: z.boolean().optional().describe("Close the persistent Tcl session after completing the action"),
    },
    withSandbox("fpga_vivado_run", async (args) => {
      try {
        const sessionId = args.sessionId?.trim() || "default";
        const action = args.action;

        if (action === "close") {
          const existing = fpgaSessions.get(sessionId);
          if (existing) {
            await existing.session.close();
            fpgaSessions.delete(sessionId);
          }
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ sessionId, action, closed: true, existed: Boolean(existing) }, null, 2),
              },
            ],
          };
        }

        let entry = fpgaSessions.get(sessionId);
        if (!entry || (args.tool && entry.session.getTool() !== args.tool)) {
          if (entry) {
            await entry.session.close();
            fpgaSessions.delete(sessionId);
          }
          const session = new VivadoTclSession({
            tool: (args.tool ?? "vivado") as TclToolKind,
            defaultTimeoutMs: args.timeoutMs,
            transportFactory: testVivadoTransportFactory,
          });
          entry = { sessionId, session };
          fpgaSessions.set(sessionId, entry);
        }

        const results: Array<{ step: string; result: TclEvalResult }> = [];
        const safeProjectPath = args.projectPath ? resolveWorkspacePath(args.projectPath) : undefined;

        if (safeProjectPath && (action === "open" || entry.session.getProjectPath() !== safeProjectPath)) {
          const openRes = await entry.session.openProject(safeProjectPath, args.timeoutMs);
          results.push({ step: "open", result: openRes });
        }

        if (action === "open") {
          if (!safeProjectPath) {
            throw new Error("'projectPath' is required when action is 'open'.");
          }
        } else if (action === "synth") {
          results.push({ step: "synth", result: await entry.session.runSynthesis(args.jobs, args.timeoutMs) });
        } else if (action === "impl") {
          results.push({ step: "impl", result: await entry.session.runImplementation(args.jobs, args.timeoutMs) });
        } else if (action === "bitstream") {
          const outPath = resolveWorkspacePath(args.bitstreamPath ?? "build/top.bit");
          results.push({ step: "bitstream", result: await entry.session.writeBitstream(outPath, args.timeoutMs) });
        } else if (action === "tcl") {
          if (!args.tclScript || args.tclScript.trim() === "") {
            throw new Error("'tclScript' is required when action is 'tcl'.");
          }
          results.push({ step: "tcl", result: await entry.session.evalTcl(args.tclScript, args.timeoutMs) });
        } else if (action === "full_flow") {
          results.push({ step: "synth", result: await entry.session.runSynthesis(args.jobs, args.timeoutMs) });
          results.push({ step: "impl", result: await entry.session.runImplementation(args.jobs, args.timeoutMs) });
          const outPath = resolveWorkspacePath(args.bitstreamPath ?? "build/top.bit");
          results.push({ step: "bitstream", result: await entry.session.writeBitstream(outPath, args.timeoutMs) });
        }

        if (args.closeAfter) {
          await entry.session.close();
          fpgaSessions.delete(sessionId);
        }

        const last = results[results.length - 1]?.result;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  sessionId,
                  tool: entry.session.getTool(),
                  action,
                  projectPath: entry.session.getProjectPath(),
                  sessionOpen: entry.session.isOpen(),
                  ok: results.every((r) => r.result.ok),
                  stdout: last?.stdout ?? "",
                  stderr: last?.stderr ?? "",
                  steps: results.map((r) => ({
                    step: r.step,
                    ok: r.result.ok,
                    durationMs: r.result.durationMs,
                    stdout: r.result.stdout,
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `fpga_vivado_run error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "fpga_parse_timing_report",
    "Parses Vivado timing summary (WNS, TNS, WHS, THS, failing endpoints, clocks) and/or utilization report (LUT, FF, BRAM, DSP, IO) from inline text or workspace files.",
    {
      timingReport: z
        .string()
        .optional()
        .describe("Vivado report_timing_summary text or workspace-relative report file path"),
      utilizationReport: z
        .string()
        .optional()
        .describe("Vivado report_utilization text or workspace-relative report file path"),
    },
    withSandbox("fpga_parse_timing_report", async (args) => {
      try {
        if (!args.timingReport && !args.utilizationReport) {
          throw new Error("Provide at least one of 'timingReport' or 'utilizationReport'.");
        }
        const timing = args.timingReport
          ? parseVivadoTimingReport(resolveSourceOrWorkspaceFile(args.timingReport))
          : undefined;
        const utilization = args.utilizationReport
          ? parseVivadoUtilizationReport(resolveSourceOrWorkspaceFile(args.utilizationReport))
          : undefined;

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...(timing ? { timing } : {}),
                  ...(utilization ? { utilization } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `fpga_parse_timing_report error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}
