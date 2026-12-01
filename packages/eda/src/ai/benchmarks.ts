// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type BenchmarkComplexity = "small" | "medium" | "large";

export interface RtlBenchmarkSpec {
  id: string;
  name: string;
  topModule: string;
  architecture: "counter" | "alu" | "fifo" | "uart" | "spi" | "crc" | "dsp" | "arbiter" | "riscv" | "lfsr" | "cpu";
  description: string;
  rtlSource: string;
  extraSources?: readonly string[] | undefined;
  defaultClockPeriodNs: number;
  complexity: BenchmarkComplexity;
}

const COUNTER8_RTL = `
module counter8 (
  input clk,
  input rst,
  input en,
  input load,
  input up_dn,
  input [7:0] d_in,
  output reg [7:0] q,
  output wire tc
);
  always @(posedge clk) begin
    if (rst) begin
      q <= 8'd0;
    end else if (load) begin
      q <= d_in;
    end else if (en) begin
      if (up_dn) begin
        q <= q + 8'd1;
      end else begin
        q <= q - 8'd1;
      end
    end
  end

  assign tc = up_dn ? (q == 8'hFF) : (q == 8'h00);
endmodule
`;

const ALU16_RTL = `
module alu16 (
  input clk,
  input rst,
  input [2:0] op,
  input [15:0] a,
  input [15:0] b,
  output reg [15:0] y,
  output reg zero,
  output reg carry
);
  reg [16:0] comb_res;

  always @* begin
    comb_res = 17'd0;
    case (op)
      3'd0: comb_res = {1'b0, a} + {1'b0, b};
      3'd1: comb_res = {1'b0, a} - {1'b0, b};
      3'd2: comb_res = {1'b0, (a & b)};
      3'd3: comb_res = {1'b0, (a | b)};
      3'd4: comb_res = {1'b0, (a ^ b)};
      3'd5: comb_res = {1'b0, (a << b[3:0])};
      3'd6: comb_res = {1'b0, (a >> b[3:0])};
      default: comb_res = {16'd0, (a < b) ? 1'b1 : 1'b0};
    endcase
  end

  always @(posedge clk) begin
    if (rst) begin
      y <= 16'd0;
      zero <= 1'b1;
      carry <= 1'b0;
    end else begin
      y <= comb_res[15:0];
      zero <= (comb_res[15:0] == 16'd0);
      carry <= comb_res[16];
    end
  end
endmodule
`;

const FIFO_SYNC_RTL = `
module fifo_sync (
  input clk,
  input rst,
  input wr_en,
  input rd_en,
  input [7:0] din,
  output reg [7:0] dout,
  output wire full,
  output wire empty,
  output reg [3:0] count
);
  reg [7:0] mem [0:7];
  reg [2:0] wr_ptr;
  reg [2:0] rd_ptr;

  wire do_wr = wr_en & ~full;
  wire do_rd = rd_en & ~empty;

  assign full = (count == 4'd8);
  assign empty = (count == 4'd0);

  always @(posedge clk) begin
    if (rst) begin
      wr_ptr <= 3'd0;
      rd_ptr <= 3'd0;
      count <= 4'd0;
      dout <= 8'd0;
    end else begin
      if (do_wr) begin
        mem[wr_ptr] <= din;
        wr_ptr <= wr_ptr + 3'd1;
      end
      if (do_rd) begin
        dout <= mem[rd_ptr];
        rd_ptr <= rd_ptr + 3'd1;
      end
      if (do_wr && !do_rd) begin
        count <= count + 4'd1;
      end else if (!do_wr && do_rd) begin
        count <= count - 4'd1;
      end
    end
  end
endmodule
`;

const UART_TX_RTL = `
module uart_tx (
  input clk,
  input rst,
  input start,
  input [7:0] data_in,
  output reg tx,
  output reg busy
);
  localparam [1:0] ST_IDLE  = 2'd0;
  localparam [1:0] ST_START = 2'd1;
  localparam [1:0] ST_DATA  = 2'd2;
  localparam [1:0] ST_STOP  = 2'd3;

  reg [1:0] state;
  reg [3:0] baud_cnt;
  reg [2:0] bit_idx;
  reg [7:0] shifter;

  wire baud_tick = (baud_cnt == 4'd15);

  always @(posedge clk) begin
    if (rst) begin
      state <= ST_IDLE;
      baud_cnt <= 4'd0;
      bit_idx <= 3'd0;
      shifter <= 8'd0;
      tx <= 1'b1;
      busy <= 1'b0;
    end else begin
      case (state)
        ST_IDLE: begin
          tx <= 1'b1;
          baud_cnt <= 4'd0;
          bit_idx <= 3'd0;
          if (start) begin
            shifter <= data_in;
            busy <= 1'b1;
            state <= ST_START;
          end else begin
            busy <= 1'b0;
          end
        end
        ST_START: begin
          tx <= 1'b0;
          if (baud_tick) begin
            baud_cnt <= 4'd0;
            state <= ST_DATA;
          end else begin
            baud_cnt <= baud_cnt + 4'd1;
          end
        end
        ST_DATA: begin
          tx <= shifter[0];
          if (baud_tick) begin
            baud_cnt <= 4'd0;
            shifter <= {1'b0, shifter[7:1]};
            if (bit_idx == 3'd7) begin
              state <= ST_STOP;
            end else begin
              bit_idx <= bit_idx + 3'd1;
            end
          end else begin
            baud_cnt <= baud_cnt + 4'd1;
          end
        end
        default: begin
          tx <= 1'b1;
          if (baud_tick) begin
            baud_cnt <= 4'd0;
            busy <= 1'b0;
            state <= ST_IDLE;
          end else begin
            baud_cnt <= baud_cnt + 4'd1;
          end
        end
      endcase
    end
  end
endmodule
`;

const SPI_MASTER_RTL = `
module spi_master (
  input clk,
  input rst,
  input start,
  input [7:0] tx_data,
  input miso,
  output reg sclk,
  output reg mosi,
  output reg cs_n,
  output reg [7:0] rx_data,
  output reg done
);
  localparam [1:0] ST_IDLE = 2'd0;
  localparam [1:0] ST_XFER = 2'd1;
  localparam [1:0] ST_DONE = 2'd2;

  reg [1:0] state;
  reg [2:0] bit_cnt;
  reg [1:0] div_cnt;
  reg [7:0] tx_shift;
  reg [7:0] rx_shift;

  always @(posedge clk) begin
    if (rst) begin
      state <= ST_IDLE;
      sclk <= 1'b0;
      mosi <= 1'b0;
      cs_n <= 1'b1;
      rx_data <= 8'd0;
      done <= 1'b0;
      bit_cnt <= 3'd0;
      div_cnt <= 2'd0;
      tx_shift <= 8'd0;
      rx_shift <= 8'd0;
    end else begin
      done <= 1'b0;
      case (state)
        ST_IDLE: begin
          sclk <= 1'b0;
          cs_n <= 1'b1;
          if (start) begin
            cs_n <= 1'b0;
            tx_shift <= tx_data;
            mosi <= tx_data[7];
            bit_cnt <= 3'd7;
            div_cnt <= 2'd0;
            state <= ST_XFER;
          end
        end
        ST_XFER: begin
          div_cnt <= div_cnt + 2'd1;
          if (div_cnt == 2'd1) begin
            sclk <= 1'b1;
            rx_shift <= {rx_shift[6:0], miso};
          end else if (div_cnt == 2'd3) begin
            sclk <= 1'b0;
            if (bit_cnt == 3'd0) begin
              rx_data <= rx_shift;
              state <= ST_DONE;
            end else begin
              bit_cnt <= bit_cnt - 3'd1;
              tx_shift <= {tx_shift[6:0], 1'b0};
              mosi <= tx_shift[6];
            end
          end
        end
        default: begin
          cs_n <= 1'b1;
          sclk <= 1'b0;
          done <= 1'b1;
          state <= ST_IDLE;
        end
      endcase
    end
  end
endmodule
`;

const CRC32_RTL = `
module crc32 (
  input clk,
  input rst,
  input clear,
  input valid,
  input [7:0] data_in,
  output reg [31:0] crc_out
);
  function [31:0] crc_step;
    input [31:0] cur;
    input bit_in;
    reg fb;
    begin
      fb = cur[0] ^ bit_in;
      crc_step = fb ? (({1'b0, cur[31:1]}) ^ 32'hEDB88320) : ({1'b0, cur[31:1]});
    end
  endfunction

  reg [31:0] next_crc;
  always @* begin
    next_crc = crc_step(crc_out, data_in[0]);
    next_crc = crc_step(next_crc, data_in[1]);
    next_crc = crc_step(next_crc, data_in[2]);
    next_crc = crc_step(next_crc, data_in[3]);
    next_crc = crc_step(next_crc, data_in[4]);
    next_crc = crc_step(next_crc, data_in[5]);
    next_crc = crc_step(next_crc, data_in[6]);
    next_crc = crc_step(next_crc, data_in[7]);
  end

  always @(posedge clk) begin
    if (rst || clear) begin
      crc_out <= 32'hFFFFFFFF;
    end else if (valid) begin
      crc_out <= next_crc;
    end
  end
endmodule
`;

const MAC_PE_RTL = `
module mac_pe (
  input clk,
  input rst,
  input clear,
  input en,
  input [7:0] a,
  input [7:0] b,
  output reg [19:0] acc,
  output reg valid_out
);
  reg [15:0] prod_reg;
  reg en_d1;

  always @(posedge clk) begin
    if (rst) begin
      prod_reg <= 16'd0;
      en_d1 <= 1'b0;
      acc <= 20'd0;
      valid_out <= 1'b0;
    end else begin
      prod_reg <= a * b;
      en_d1 <= en;
      if (clear) begin
        acc <= 20'd0;
        valid_out <= 1'b0;
      end else if (en_d1) begin
        acc <= acc + {4'd0, prod_reg};
        valid_out <= 1'b1;
      end else begin
        valid_out <= 1'b0;
      end
    end
  end
endmodule
`;

const FSM_ARBITER_RTL = `
module fsm_arbiter (
  input clk,
  input rst,
  input [3:0] req,
  input lock,
  output reg [3:0] gnt,
  output wire valid
);
  reg [1:0] rr_ptr;
  reg [3:0] next_gnt;

  assign valid = |gnt;

  always @* begin
    next_gnt = 4'b0000;
    case (rr_ptr)
      2'd0: begin
        if (req[0]) next_gnt = 4'b0001;
        else if (req[1]) next_gnt = 4'b0010;
        else if (req[2]) next_gnt = 4'b0100;
        else if (req[3]) next_gnt = 4'b1000;
      end
      2'd1: begin
        if (req[1]) next_gnt = 4'b0010;
        else if (req[2]) next_gnt = 4'b0100;
        else if (req[3]) next_gnt = 4'b1000;
        else if (req[0]) next_gnt = 4'b0001;
      end
      2'd2: begin
        if (req[2]) next_gnt = 4'b0100;
        else if (req[3]) next_gnt = 4'b1000;
        else if (req[0]) next_gnt = 4'b0001;
        else if (req[1]) next_gnt = 4'b0010;
      end
      default: begin
        if (req[3]) next_gnt = 4'b1000;
        else if (req[0]) next_gnt = 4'b0001;
        else if (req[1]) next_gnt = 4'b0010;
        else if (req[2]) next_gnt = 4'b0100;
      end
    endcase
  end

  always @(posedge clk) begin
    if (rst) begin
      gnt <= 4'b0000;
      rr_ptr <= 2'd0;
    end else if (!(lock && (|(gnt & req)))) begin
      gnt <= next_gnt;
      if (next_gnt == 4'b0001) rr_ptr <= 2'd1;
      else if (next_gnt == 4'b0010) rr_ptr <= 2'd2;
      else if (next_gnt == 4'b0100) rr_ptr <= 2'd3;
      else if (next_gnt == 4'b1000) rr_ptr <= 2'd0;
    end
  end
endmodule
`;

const RISCV_MINI_ALU_RTL = `
module riscv_mini_alu (
  input clk,
  input rst,
  input [3:0] alu_ctrl,
  input [31:0] rs1,
  input [31:0] rs2,
  output reg [31:0] rd,
  output reg eq_flag,
  output reg lt_flag,
  output reg ltu_flag
);
  wire [4:0] shamt = rs2[4:0];
  wire signed [31:0] s_rs1 = rs1;
  wire signed [31:0] s_rs2 = rs2;
  reg [31:0] comb_rd;

  always @* begin
    case (alu_ctrl)
      4'd0: comb_rd = rs1 + rs2;                    // ADD
      4'd1: comb_rd = rs1 - rs2;                    // SUB
      4'd2: comb_rd = rs1 << shamt;                 // SLL
      4'd3: comb_rd = (s_rs1 < s_rs2) ? 32'd1 : 32'd0; // SLT
      4'd4: comb_rd = (rs1 < rs2) ? 32'd1 : 32'd0;     // SLTU
      4'd5: comb_rd = rs1 ^ rs2;                    // XOR
      4'd6: comb_rd = rs1 >> shamt;                 // SRL
      4'd7: comb_rd = s_rs1 >>> shamt;              // SRA
      4'd8: comb_rd = rs1 | rs2;                    // OR
      default: comb_rd = rs1 & rs2;                 // AND
    endcase
  end

  always @(posedge clk) begin
    if (rst) begin
      rd <= 32'd0;
      eq_flag <= 1'b0;
      lt_flag <= 1'b0;
      ltu_flag <= 1'b0;
    end else begin
      rd <= comb_rd;
      eq_flag <= (rs1 == rs2);
      lt_flag <= (s_rs1 < s_rs2);
      ltu_flag <= (rs1 < rs2);
    end
  end
endmodule
`;

const SHIFT_REG_LFSR_RTL = `
module shift_reg_lfsr (
  input clk,
  input rst,
  input load,
  input en,
  input [15:0] seed,
  output reg [15:0] state,
  output wire serial_out,
  output wire parity
);
  wire lsb = state[0];
  wire [15:0] shifted = {1'b0, state[15:1]};
  wire [15:0] next_state = lsb ? (shifted ^ 16'hB400) : shifted;

  assign serial_out = state[0];
  assign parity = ^state;

  always @(posedge clk) begin
    if (rst) begin
      state <= 16'hACE1;
    end else if (load) begin
      state <= (seed == 16'd0) ? 16'hACE1 : seed;
    end else if (en) begin
      state <= next_state;
    end
  end
endmodule
`;

export const RTL_BENCHMARKS: readonly RtlBenchmarkSpec[] = [
  {
    id: "counter8",
    name: "8-bit Up/Down Loadable Counter",
    topModule: "counter8",
    architecture: "counter",
    description: "8-bit synchronous up/down counter with parallel load, enable, and terminal count output.",
    rtlSource: COUNTER8_RTL.trim() + "\n",
    defaultClockPeriodNs: 2.5,
    complexity: "small",
  },
  {
    id: "alu16",
    name: "16-bit Registered Multi-Op ALU",
    topModule: "alu16",
    architecture: "alu",
    description: "16-bit 8-operation ALU with registered output, zero flag, and carry-out.",
    rtlSource: ALU16_RTL.trim() + "\n",
    defaultClockPeriodNs: 4.0,
    complexity: "medium",
  },
  {
    id: "fifo_sync",
    name: "8x8 Synchronous FIFO",
    topModule: "fifo_sync",
    architecture: "fifo",
    description: "8-entry 8-bit synchronous FIFO with read/write pointers, occupancy counter, full and empty flags.",
    rtlSource: FIFO_SYNC_RTL.trim() + "\n",
    defaultClockPeriodNs: 3.5,
    complexity: "medium",
  },
  {
    id: "uart_tx",
    name: "UART 8N1 Transmitter FSM",
    topModule: "uart_tx",
    architecture: "uart",
    description: "Serial UART transmitter with 4-state FSM, baud-rate divider, and shift register.",
    rtlSource: UART_TX_RTL.trim() + "\n",
    defaultClockPeriodNs: 3.0,
    complexity: "small",
  },
  {
    id: "spi_master",
    name: "SPI Mode-0 Master Controller",
    topModule: "spi_master",
    architecture: "spi",
    description: "Full-duplex 8-bit SPI master controller with clock divider and chip-select FSM.",
    rtlSource: SPI_MASTER_RTL.trim() + "\n",
    defaultClockPeriodNs: 3.0,
    complexity: "small",
  },
  {
    id: "crc32",
    name: "IEEE 802.3 Byte-Wide CRC-32",
    topModule: "crc32",
    architecture: "crc",
    description: "Single-cycle 8-bit parallel CRC-32 generator using polynomial 0xEDB88320.",
    rtlSource: CRC32_RTL.trim() + "\n",
    defaultClockPeriodNs: 5.0,
    complexity: "medium",
  },
  {
    id: "mac_pe",
    name: "8x8 Systolic MAC Processing Element",
    topModule: "mac_pe",
    architecture: "dsp",
    description: "Two-stage pipelined 8x8 multiplier and 20-bit accumulator processing element.",
    rtlSource: MAC_PE_RTL.trim() + "\n",
    defaultClockPeriodNs: 5.0,
    complexity: "medium",
  },
  {
    id: "fsm_arbiter",
    name: "4-Way Round-Robin Bus Arbiter",
    topModule: "fsm_arbiter",
    architecture: "arbiter",
    description: "4-port rotating-priority bus arbiter FSM with grant locking.",
    rtlSource: FSM_ARBITER_RTL.trim() + "\n",
    defaultClockPeriodNs: 2.5,
    complexity: "small",
  },
  {
    id: "riscv_mini_alu",
    name: "32-bit RV32I ALU & Branch Unit",
    topModule: "riscv_mini_alu",
    architecture: "riscv",
    description: "32-bit RISC-V integer ALU (ADD/SUB/shifts/signed+unsigned comparisons/bitwise) and branch flags.",
    rtlSource: RISCV_MINI_ALU_RTL.trim() + "\n",
    defaultClockPeriodNs: 6.0,
    complexity: "large",
  },
  {
    id: "shift_reg_lfsr",
    name: "16-bit Galois LFSR",
    topModule: "shift_reg_lfsr",
    architecture: "lfsr",
    description: "16-bit maximal-length Galois LFSR with non-zero seed loading, serial output, and parity.",
    rtlSource: SHIFT_REG_LFSR_RTL.trim() + "\n",
    defaultClockPeriodNs: 2.5,
    complexity: "small",
  },
];

export const RTL_BENCHMARK_MAP: ReadonlyMap<string, RtlBenchmarkSpec> = new Map(RTL_BENCHMARKS.map((b) => [b.id, b]));

export function listRtlBenchmarkIds(): string[] {
  return RTL_BENCHMARKS.map((b) => b.id);
}

export function getRtlBenchmark(id: string): RtlBenchmarkSpec {
  const found = RTL_BENCHMARK_MAP.get(id);
  if (!found) {
    throw new Error(`Unknown RTL benchmark '${id}'. Available benchmarks: ${listRtlBenchmarkIds().join(", ")}.`);
  }
  return found;
}

function resolveArlet6502Dir(explicitDir?: string): string {
  const candidates: string[] = [];
  if (explicitDir) candidates.push(resolve(explicitDir));

  const thisDir = dirname(fileURLToPath(import.meta.url));
  candidates.push(resolve(thisDir, "../../../../apps/docs/scripts/fixtures/verilog-6502"));
  candidates.push(resolve(thisDir, "../../../../../apps/docs/scripts/fixtures/verilog-6502"));
  candidates.push(resolve(process.cwd(), "apps/docs/scripts/fixtures/verilog-6502"));
  candidates.push(resolve(process.cwd(), "../../apps/docs/scripts/fixtures/verilog-6502"));

  for (const dir of candidates) {
    if (existsSync(resolve(dir, "cpu.v")) && existsSync(resolve(dir, "ALU.v"))) {
      return dir;
    }
  }
  throw new Error(`Unable to locate Arlet 6502 fixtures (cpu.v, ALU.v). Searched: ${candidates.join(", ")}.`);
}

/**
 * Loads the multi-file Arlet 6502 CPU + ALU RTL benchmark from `apps/docs/scripts/fixtures/verilog-6502/`.
 */
export function loadArlet6502Benchmark(fixturesDir?: string): RtlBenchmarkSpec {
  const dir = resolveArlet6502Dir(fixturesDir);
  const cpuSrc = readFileSync(resolve(dir, "cpu.v"), "utf8");
  const aluSrc = readFileSync(resolve(dir, "ALU.v"), "utf8");
  return {
    id: "arlet_6502",
    name: "Arlet Ottens MOS 6502 CPU",
    topModule: "cpu",
    architecture: "cpu",
    description: "Complete 8-bit MOS 6502 microprocessor core (cpu.v + ALU.v) with PLA/register-file synthesis.",
    rtlSource: cpuSrc,
    extraSources: [aluSrc],
    defaultClockPeriodNs: 10.0,
    complexity: "large",
  };
}
