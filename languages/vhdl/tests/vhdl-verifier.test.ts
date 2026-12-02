// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HDL_BUS_PROTOCOL, validateVhdl, verifyVhdlArchitecture } from "../src/index.js";

describe("@modelscript/vhdl — Formal Architecture Verifier", () => {
  it("verifies clean combinational VHDL with zero diagnostics", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity mux2 is
  port (
    a   : in  std_logic;
    b   : in  std_logic;
    sel : in  std_logic;
    y   : out std_logic
  );
end entity mux2;

architecture rtl of mux2 is
  signal tmp : std_logic;
begin
  process(a, b, sel)
  begin
    if sel = '1' then
      tmp <= a;
    else
      tmp <= b;
    end if;
  end process;
  y <= tmp;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, true, `Expected clean verification, got: ${JSON.stringify(res.diagnostics)}`);
    assert.deepEqual(res.architectureNames, ["rtl"]);
    assert.equal(res.diagnostics.length, 0);
  });

  it("detects IEEE 1164 uninitialized 'U' signal propagating to output port", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity uninit_out is
  port (
    a : in  std_logic;
    y : out std_logic
  );
end entity uninit_out;

architecture rtl of uninit_out is
  signal uninit_sig : std_logic;
begin
  y <= a and uninit_sig;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, false);
    const diags = res.diagnostics.filter((d) => d.code === "VHDL_UNINIT_OR_X_PROPAGATION");
    assert.ok(diags.length >= 1, `Expected VHDL_UNINIT_OR_X_PROPAGATION, got: ${JSON.stringify(res.diagnostics)}`);
    assert.ok(diags.some((d) => d.signalName === "y" && d.message.includes("'U'")));
  });

  it("detects explicit 'X' and 'Z' driving output ports and if/case conditions", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity xz_prop is
  port (
    a   : in  std_logic;
    y1  : out std_logic;
    y2  : out std_logic
  );
end entity xz_prop;

architecture rtl of xz_prop is
  signal bad_sel : std_logic := 'X';
  signal bus_sig : std_logic := 'Z';
begin
  y1 <= bus_sig;
  process(a, bad_sel)
  begin
    if bad_sel = '1' then
      y2 <= a;
    else
      y2 <= '0';
    end if;
  end process;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, false);
    const diags = res.diagnostics.filter((d) => d.code === "VHDL_UNINIT_OR_X_PROPAGATION");
    assert.ok(
      diags.some((d) => d.signalName === "y1" && d.message.includes("'Z'")),
      `Expected 'Z' propagation on y1, got: ${JSON.stringify(diags)}`,
    );
    assert.ok(
      diags.some((d) => d.message.includes("'if' condition") && d.message.includes("'X'")),
      `Expected 'X' propagation in if condition, got: ${JSON.stringify(diags)}`,
    );
  });

  it("detects 'U' propagating into a case selector", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity case_uninit is
  port (
    y : out std_logic
  );
end entity case_uninit;

architecture rtl of case_uninit is
  signal sel : std_logic_vector(1 downto 0);
begin
  process(sel)
  begin
    case sel is
      when "00" => y <= '0';
      when others => y <= '1';
    end case;
  end process;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, false);
    assert.ok(
      res.diagnostics.some((d) => d.code === "VHDL_UNINIT_OR_X_PROPAGATION" && d.message.includes("'case' condition")),
      `Expected case condition uninit diagnostic, got: ${JSON.stringify(res.diagnostics)}`,
    );
  });

  it("detects unintended latch inference in combinational process missing else", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity latch_if is
  port (
    en : in  std_logic;
    d  : in  std_logic;
    q  : out std_logic
  );
end entity latch_if;

architecture rtl of latch_if is
begin
  process(en, d)
  begin
    if en = '1' then
      q <= d;
    end if;
  end process;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, false);
    const latches = res.diagnostics.filter((d) => d.code === "VHDL_INFERRED_LATCH");
    assert.equal(latches.length, 1, `Expected 1 latch diagnostic, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(latches[0]!.signalName, "q");
  });

  it("detects unintended latch inference in combinational case without when others", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity latch_case is
  port (
    sel : in  std_logic_vector(1 downto 0);
    y   : out std_logic
  );
end entity latch_case;

architecture rtl of latch_case is
begin
  process(sel)
  begin
    case sel is
      when "00" => y <= '0';
      when "01" => y <= '1';
    end case;
  end process;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, false);
    const latches = res.diagnostics.filter((d) => d.code === "VHDL_INFERRED_LATCH");
    assert.equal(latches.length, 1, `Expected 1 latch diagnostic, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(latches[0]!.signalName, "y");
    assert.ok(latches[0]!.message.includes("when others"));
  });

  it("does NOT flag latch for clocked rising_edge/falling_edge processes or default-assigned combinational processes", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity dff_and_default is
  port (
    clk : in  std_logic;
    en  : in  std_logic;
    d   : in  std_logic;
    q1  : out std_logic;
    q2  : out std_logic;
    y   : out std_logic
  );
end entity dff_and_default;

architecture rtl of dff_and_default is
begin
  process(clk)
  begin
    if rising_edge(clk) then
      if en = '1' then
        q1 <= d;
      end if;
    end if;
  end process;

  process(clk)
  begin
    if falling_edge(clk) then
      q2 <= d;
    end if;
  end process;

  process(en, d)
  begin
    y <= '0';
    if en = '1' then
      y <= d;
    end if;
  end process;
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    const latches = res.diagnostics.filter((d) => d.code === "VHDL_INFERRED_LATCH");
    assert.equal(latches.length, 0, `Expected 0 latch diagnostics, got: ${JSON.stringify(latches)}`);
    assert.equal(res.verified, true, `Expected clean verification, got: ${JSON.stringify(res.diagnostics)}`);
  });

  it("detects bit-width truncation on std_logic_vector, unsigned, and signed assignments", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity trunc_demo is
  port (
    wide_in : in  std_logic_vector(15 downto 0);
    a       : in  unsigned(7 downto 0);
    b       : in  unsigned(7 downto 0);
    narrow  : out std_logic_vector(7 downto 0);
    sum8    : out unsigned(7 downto 0);
    s8      : out signed(7 downto 0)
  );
end entity trunc_demo;

architecture rtl of trunc_demo is
begin
  narrow <= wide_in;
  sum8 <= a + b;
  s8 <= to_signed(200, 8);
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    assert.equal(res.verified, false);
    const truncs = res.diagnostics.filter((d) => d.code === "VHDL_BITWIDTH_TRUNCATION");
    assert.ok(
      truncs.some((d) => d.signalName === "narrow"),
      `Expected truncation on narrow: ${JSON.stringify(truncs)}`,
    );
    assert.ok(
      truncs.some((d) => d.signalName === "sum8"),
      `Expected truncation on sum8: ${JSON.stringify(truncs)}`,
    );
    assert.ok(
      truncs.some((d) => d.signalName === "s8"),
      `Expected truncation on s8: ${JSON.stringify(truncs)}`,
    );
  });

  it("allows widening and within-range unsigned/signed assignments without truncation warnings", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity safe_width is
  port (
    a   : in  unsigned(3 downto 0);
    b   : in  unsigned(3 downto 0);
    sum : out unsigned(7 downto 0);
    s8  : out signed(7 downto 0)
  );
end entity safe_width;

architecture rtl of safe_width is
begin
  sum <= a + b;
  s8 <= to_signed(-100, 8);
end architecture rtl;
`;
    const res = verifyVhdlArchitecture(src);
    const truncs = res.diagnostics.filter((d) => d.code === "VHDL_BITWIDTH_TRUNCATION");
    assert.equal(truncs.length, 0, `Expected 0 truncation diagnostics, got: ${JSON.stringify(truncs)}`);
    assert.equal(res.verified, true, `Expected verified=true, got: ${JSON.stringify(res.diagnostics)}`);
  });

  it("surfaces formal verification diagnostics in validateVhdl under source 'vhdl-verifier'", () => {
    const src = `
library ieee;
use ieee.std_logic_1164.all;

entity lsp_demo is
  port (
    en : in  std_logic;
    d  : in  std_logic;
    q  : out std_logic
  );
end entity lsp_demo;

architecture rtl of lsp_demo is
begin
  process(en, d)
  begin
    if en = '1' then
      q <= d;
    end if;
  end process;
end architecture rtl;
`;
    const lspDiags = validateVhdl(src, "lsp_demo.vhd");
    const formalDiag = lspDiags.find((d) => d.source === "vhdl-verifier" && d.code === "VHDL_INFERRED_LATCH");
    assert.ok(formalDiag, `Expected vhdl-verifier diagnostic, got: ${JSON.stringify(lspDiags)}`);
  });

  it("suppresses false-positive VHDL_BITWIDTH_TRUNCATION via KnownBitsDomain on lossless masks/shifts/slices and catches lossy ones", () => {
    const safeSrc = `
library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity lossless_vhdl is
  port (
    x        : in  std_logic_vector(7 downto 0);
    y_hex    : out std_logic_vector(3 downto 0);
    y_bin    : out std_logic_vector(3 downto 0);
    y_srl    : out std_logic_vector(3 downto 0);
    y_shr    : out unsigned(3 downto 0);
    y_slice  : out std_logic_vector(3 downto 0);
    y_touns  : out unsigned(3 downto 0)
  );
end entity lossless_vhdl;

architecture rtl of lossless_vhdl is
begin
  y_hex <= x and x"0F";
  y_bin <= x and b"0000_1111";
  y_srl <= x srl 4;
  y_shr <= shift_right(unsigned(x), 4);
  y_slice <= x(3 downto 0);
  y_touns <= to_unsigned(12, 8) and x"0F";
end architecture rtl;
`;
    const safeRes = verifyVhdlArchitecture(safeSrc);
    const safeTruncs = safeRes.diagnostics.filter((d) => d.code === "VHDL_BITWIDTH_TRUNCATION");
    assert.equal(safeTruncs.length, 0, `Expected 0 truncation warnings, got: ${JSON.stringify(safeTruncs)}`);
    assert.equal(safeRes.verified, true, `Unexpected diagnostics: ${JSON.stringify(safeRes.diagnostics)}`);

    const lossySrc = `
library ieee;
use ieee.std_logic_1164.all;

entity lossy_vhdl is
  port (
    x          : in  std_logic_vector(7 downto 0);
    y_wide     : out std_logic_vector(3 downto 0);
    y_srl2     : out std_logic_vector(3 downto 0)
  );
end entity lossy_vhdl;

architecture rtl of lossy_vhdl is
begin
  y_wide <= x and x"1F";
  y_srl2 <= x srl 2;
end architecture rtl;
`;
    const lossyRes = verifyVhdlArchitecture(lossySrc);
    const lossyTruncs = lossyRes.diagnostics.filter((d) => d.code === "VHDL_BITWIDTH_TRUNCATION");
    assert.ok(
      lossyTruncs.some((d) => d.signalName === "y_wide"),
      `Expected y_wide truncation: ${JSON.stringify(lossyTruncs)}`,
    );
    assert.ok(
      lossyTruncs.some((d) => d.signalName === "y_srl2"),
      `Expected y_srl2 truncation: ${JSON.stringify(lossyTruncs)}`,
    );
  });

  it("enforces HDL_BUS_PROTOCOL (TypestateDomain) for VHDL FIFO push/pop and AXI stream valid/ready/reset", () => {
    assert.equal(HDL_BUS_PROTOCOL.name, "HDL_BUS_PROTOCOL");

    const bugSrc = `
library ieee;
use ieee.std_logic_1164.all;

entity vhdl_bus_bug is
  port (
    clk           : in  std_logic;
    rst           : in  std_logic;
    full          : in  std_logic;
    empty         : in  std_logic;
    push_req      : in  std_logic;
    pop_req       : in  std_logic;
    m_axis_tready : in  std_logic;
    send          : in  std_logic;
    wr_en         : out std_logic;
    rd_en         : out std_logic;
    m_axis_tvalid : out std_logic
  );
end entity vhdl_bus_bug;

architecture rtl of vhdl_bus_bug is
begin
  process(clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        wr_en <= '0';
        rd_en <= '0';
        m_axis_tvalid <= '0';
      else
        if push_req = '1' then
          wr_en <= '1';
        else
          wr_en <= '0';
        end if;
        if pop_req = '1' then
          rd_en <= '1';
        else
          rd_en <= '0';
        end if;
        if send = '1' then
          m_axis_tvalid <= '1';
        end if;
      end if;
    end if;
  end process;
end architecture rtl;
`;
    const bugRes = verifyVhdlArchitecture(bugSrc);
    assert.equal(bugRes.verified, false);
    const proto = bugRes.diagnostics.filter((d) => d.code === "VHDL_PROTOCOL_VIOLATION");
    assert.ok(
      proto.some((d) => d.signalName === "wr_en"),
      `Expected wr_en protocol violation: ${JSON.stringify(proto)}`,
    );
    assert.ok(
      proto.some((d) => d.signalName === "rd_en"),
      `Expected rd_en protocol violation: ${JSON.stringify(proto)}`,
    );
    assert.ok(
      proto.some((d) => d.signalName === "m_axis_tvalid"),
      `Expected m_axis_tvalid protocol violation: ${JSON.stringify(proto)}`,
    );

    const safeSrc = `
library ieee;
use ieee.std_logic_1164.all;

entity vhdl_bus_safe is
  port (
    clk           : in  std_logic;
    rst           : in  std_logic;
    full          : in  std_logic;
    empty         : in  std_logic;
    push_req      : in  std_logic;
    pop_req       : in  std_logic;
    m_axis_tready : in  std_logic;
    send          : in  std_logic;
    wr_en         : out std_logic;
    rd_en         : out std_logic;
    m_axis_tvalid : out std_logic
  );
end entity vhdl_bus_safe;

architecture rtl of vhdl_bus_safe is
begin
  process(clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        wr_en <= '0';
        rd_en <= '0';
        m_axis_tvalid <= '0';
      else
        if (push_req = '1') and (full = '0') then
          wr_en <= '1';
        else
          wr_en <= '0';
        end if;
        if (pop_req = '1') and (empty = '0') then
          rd_en <= '1';
        else
          rd_en <= '0';
        end if;
        if (send = '1') and (m_axis_tready = '1') then
          m_axis_tvalid <= '1';
        elsif m_axis_tready = '1' then
          m_axis_tvalid <= '0';
        end if;
      end if;
    end if;
  end process;
end architecture rtl;
`;
    const safeRes = verifyVhdlArchitecture(safeSrc);
    assert.equal(safeRes.verified, true, `Unexpected protocol diagnostics: ${JSON.stringify(safeRes.diagnostics)}`);
  });

  it("proves safe clocked counter bounds (Green) and witnesses overflow/array OOB (Red) via Level 2 CHC CEGAR", () => {
    const safeSrc = `
library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity safe_counter is
  port (
    clk : in  std_logic;
    rst : in  std_logic;
    q   : out unsigned(3 downto 0)
  );
end entity safe_counter;

architecture rtl of safe_counter is
  signal cnt : unsigned(3 downto 0) := (others => '0');
begin
  process(clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        cnt <= (others => '0');
      elsif cnt < 10 then
        cnt <= cnt + 1;
      end if;
    end if;
  end process;
  q <= cnt;
end architecture rtl;
`;
    const safeRes = verifyVhdlArchitecture(safeSrc);
    assert.equal(
      safeRes.verified,
      true,
      `Expected safe VHDL counter proof, got: ${JSON.stringify(safeRes.diagnostics)}`,
    );
    assert.ok(safeRes.cegarOutcomes && safeRes.cegarOutcomes.length >= 1);
    assert.equal(safeRes.cegarOutcomes[0]?.classification, "green");

    const bugSrc = `
library ieee;
use ieee.std_logic_1164.all;
use ieee.numeric_std.all;

entity buggy_counter is
  port (
    clk  : in  std_logic;
    rst  : in  std_logic;
    q    : out unsigned(2 downto 0);
    dout : out std_logic_vector(7 downto 0)
  );
end entity buggy_counter;

architecture rtl of buggy_counter is
  type mem_t is array (0 to 7) of std_logic_vector(7 downto 0);
  signal mem : mem_t;
  signal cnt : unsigned(2 downto 0) := (others => '0');
  signal ptr : integer range 0 to 15 := 0;
begin
  process(clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        cnt <= (others => '0');
        ptr <= 0;
        dout <= (others => '0');
      else
        if cnt < 10 then
          cnt <= cnt + 1;
        end if;
        if ptr < 10 then
          dout <= mem(ptr);
          ptr <= ptr + 1;
        end if;
      end if;
    end if;
  end process;
  q <= cnt;
end architecture rtl;
`;
    const bugRes = verifyVhdlArchitecture(bugSrc);
    assert.equal(bugRes.verified, false);
    const ovfs = bugRes.diagnostics.filter((d) => d.code === "VHDL_COUNTER_OVERFLOW");
    assert.ok(
      ovfs.some((d) => d.signalName === "cnt" && d.counterexample?.["cnt"] === 8),
      `Expected cnt=8 witness, got: ${JSON.stringify(ovfs)}`,
    );
    assert.ok(
      ovfs.some((d) => d.signalName === "ptr" && d.counterexample?.["ptr"] === 8),
      `Expected ptr=8 witness, got: ${JSON.stringify(ovfs)}`,
    );
    assert.ok(bugRes.cegarOutcomes?.some((o) => o.classification === "red"));
  });
});
