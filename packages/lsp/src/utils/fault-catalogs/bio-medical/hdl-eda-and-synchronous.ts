// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * HDL, synchronous languages, and EDA layout/netlist fault catalogs.
 */
export const HDL_EDA_AND_SYNCHRONOUS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  vhdl: [
    {
      id: "undeclared-signal",
      title: "Undeclared VHDL signal reference",
      description: "Concurrent assignment reads undeclared signal missing_carry_in (VHDL2002)",
      category: "semantic",
      code: "VHDL2002",
      anchor: {
        fallbackRegex: /^end architecture\b/m,
        position: "before",
        snippet: "  sum <= missing_carry_in xor a;\n",
      },
    },
    {
      id: "port-direction-violation",
      title: "Input port driven inside architecture",
      description: "Drives IN-mode port 'a' in concurrent signal assignment (VHDL3001)",
      category: "type",
      code: "VHDL3001",
      anchor: {
        fallbackRegex: /^end architecture\b/m,
        position: "before",
        snippet: "  a <= b and cin;\n",
      },
    },
    {
      id: "duplicate-port-decl",
      title: "Duplicate entity port declaration",
      description: "Redeclares output port 'sum' in FullAdder port list (VHDL2001)",
      category: "semantic",
      code: "VHDL2001",
      anchor: {
        fallbackRegex: /^\s*\);\s*\nend entity/m,
        position: "before",
        snippet: ";\n    sum  : out std_logic",
      },
    },
    {
      id: "mismatched-end-arch",
      title: "Mismatched architecture end identifier",
      description: "Closing identifier wrong_name mismatches architecture bad on missing entity (VHDL1002)",
      category: "syntax",
      code: "VHDL1002",
      anchor: {
        position: "after",
        snippet: "\narchitecture bad of MissingEntity is\nbegin\nend architecture wrong_name;",
      },
    },
  ],

  verilog: [
    {
      id: "undeclared-net",
      title: "Undeclared Verilog net identifier",
      description: "Continuous assignment references undeclared net missing_bus_bit (VLOG2003)",
      category: "semantic",
      code: "VLOG2003",
      anchor: {
        fallbackRegex: /^endmodule\b/m,
        position: "before",
        snippet: "  wire fault_net;\n  assign fault_net = missing_bus_bit;\n",
      },
    },
    {
      id: "width-mismatch",
      title: "Bit-vector width truncation (2-bit <= 8-bit)",
      description: "Assigns 8-bit bus 'DI' to 2-bit wire narrow_fault causing silent MSB truncation (VLOG5006)",
      category: "type",
      code: "VLOG5006",
      anchor: {
        fallbackRegex: /^endmodule\b/m,
        position: "before",
        snippet: "  wire [1:0] narrow_fault;\n  assign narrow_fault = DI;\n",
      },
    },
    {
      id: "blocking-in-sequential",
      title: "Blocking assignment in clocked always block",
      description: "Uses blocking '=' instead of non-blocking '<=' inside posedge clk block (VLOG3001)",
      category: "semantic",
      code: "VLOG3001",
      anchor: {
        fallbackRegex: /^endmodule\b/m,
        position: "before",
        snippet: "  reg [7:0] fault_reg;\n  always @(posedge clk) fault_reg = DI;\n",
      },
    },
    {
      id: "unclosed-module",
      title: "Unclosed Verilog module header",
      description: "Submodule port list is missing closing parenthesis and endmodule (VLOG1001)",
      category: "syntax",
      code: "VLOG1001",
      anchor: {
        position: "after",
        snippet: "\nmodule broken_sub(input wire x",
      },
    },
  ],

  lustre: [
    {
      id: "undeclared-stream",
      title: "Undeclared Lustre dataflow stream",
      description: "References undeclared input stream missing_sensor in node equation (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  y = missing_sensor + dt;\n",
      },
    },
    {
      id: "clock-mismatch",
      title: "Lustre clock-calculus mismatch",
      description: "Combines base-clock stream y with sampled stream ys (on tick) without merge (LUSTRE-CLK)",
      category: "type",
      code: "LUSTRE-CLK",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  ys = y + ys;\n",
      },
    },
    {
      id: "combinatorial-cycle",
      title: "Instantaneous algebraic dependency cycle",
      description: "Defines y instantaneously in terms of y without pre() delay (LUSTRE-CYCLE)",
      category: "topology",
      code: "LUSTRE-CYCLE",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  y = y + 1.0;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "Missing semicolon in Lustre equation",
      description: "Equation before tel lacks terminating semicolon (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^tel\b/m,
        position: "before",
        snippet: "  broken_eq = u * 2.0\n",
      },
    },
  ],

  esterel: [
    {
      id: "undeclared-signal",
      title: "Emit undeclared Esterel signal",
      description: "Emits pure signal GHOST_OUT not declared in module interface (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^each R\b/m,
        position: "before",
        snippet: ";\n  emit GHOST_OUT\n",
      },
    },
    {
      id: "emit-input-signal",
      title: "Emitting read-only input signal",
      description: "Attempts to emit input signal A inside ABRO body (EST-DIR)",
      category: "type",
      code: "EST-DIR",
      anchor: {
        fallbackRegex: /^each R\b/m,
        position: "before",
        snippet: ";\n  emit A\n",
      },
    },
    {
      id: "instantaneous-loop",
      title: "Instantaneous non-halting Esterel loop",
      description: "Loop body executes 'nothing' with zero pause/await ticks (EST-CAUSAL)",
      category: "topology",
      code: "EST-CAUSAL",
      anchor: {
        fallbackRegex: /^end module\b/m,
        position: "before",
        snippet: "loop nothing end loop;\n",
      },
    },
    {
      id: "unclosed-parallel",
      title: "Unclosed Esterel parallel operator",
      description: "Parallel composition '[ await A ||' is missing right branch and ']' (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nmodule BROKEN: [ await A ||",
      },
    },
  ],

  sdl: [
    {
      id: "undeclared-signal",
      title: "Input transition on undeclared SDL signal",
      description: "Process Watchdog awaits UnknownSignal not declared in SYSTEM (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*ENDPROCESS\b/m,
        position: "before",
        snippet: "        INPUT UnknownSignal;\n          NEXTSTATE Armed;\n",
      },
    },
    {
      id: "undefined-nextstate",
      title: "Transition to undefined SDL state",
      description: "NEXTSTATE NonExistentState targets a state not defined in Watchdog (SDL-STATE)",
      category: "topology",
      code: "SDL-STATE",
      anchor: {
        fallbackRegex: /^\s*ENDPROCESS\b/m,
        position: "before",
        snippet: "        INPUT Kick;\n          NEXTSTATE NonExistentState;\n",
      },
    },
    {
      id: "type-mismatch-task",
      title: "Boolean assigned to Integer DCL variable",
      description: "TASK assigns Boolean True to Integer variable misses (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        fallbackRegex: /^\s*ENDPROCESS\b/m,
        position: "before",
        snippet: "          TASK misses := True;\n",
      },
    },
    {
      id: "unclosed-process",
      title: "Unclosed SDL PROCESS block",
      description: "PROCESS BrokenProc omits ENDPROCESS terminator (M2005)",
      category: "syntax",
      code: "M2005",
      anchor: {
        position: "after",
        snippet: "\nPROCESS BrokenProc;\n  START;",
      },
    },
  ],

  edif: [
    {
      id: "dangling-instance-ref",
      title: "EDIF net references missing instance",
      description: "Net N_FAULT joins port on undeclared instance U_MISSING (EDIF3004)",
      category: "topology",
      code: "EDIF3004",
      anchor: {
        cstNodeTypes: ["Contents"],
        occurrence: "first",
        position: "after-open",
        fallbackRegex: /\(contents\b/,
        snippet: "\n          (net N_FAULT (joined (portRef VIN) (portRef A (instanceRef U_MISSING))))",
      },
    },
    {
      id: "dangling-cell-ref",
      title: "Instance references missing cellRef",
      description: "Instance U_BAD instantiates nonexistent cell NONEXISTENT_CELL (EDIF3002)",
      category: "semantic",
      code: "EDIF3002",
      anchor: {
        cstNodeTypes: ["Instance"],
        occurrence: "first",
        position: "before",
        fallbackRegex: /\(instance\b/,
        snippet: "(instance U_BAD (viewRef PRIM (cellRef NONEXISTENT_CELL)))\n          ",
      },
    },
    {
      id: "duplicate-net-name",
      title: "Duplicate EDIF net identifier",
      description: "Redeclares net N_IN inside TOP_RC NETLIST view (EDIF2004)",
      category: "semantic",
      code: "EDIF2004",
      anchor: {
        cstNodeTypes: ["Net"],
        occurrence: "first",
        position: "before",
        fallbackRegex: /\(net\b/,
        snippet: "(net N_IN (joined (portRef VOUT)))\n          ",
      },
    },
    {
      id: "unbalanced-edif-paren",
      title: "Unbalanced EDIF S-expression parentheses",
      description: "Trailing EDIF form lacks closing parentheses (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n(edif BrokenCell (edifVersion 2 0 0)",
      },
    },
  ],

  gdsii: [
    {
      id: "unclosed-polygon-xy",
      title: "Unclosed GDSII BOUNDARY polygon",
      description: "BOUNDARY XY vertex list start and end coordinates do not match (GDS2001)",
      category: "topology",
      code: "GDS2001",
      anchor: {
        fallbackRegex: /^ENDSTR\b/m,
        position: "before",
        snippet: "  BOUNDARY\n  LAYER 5\n  DATATYPE 0\n  XY 0: 0  500: 0  500: 250  100: 250\n  ENDEL\n",
      },
    },
    {
      id: "invalid-layer-number",
      title: "Negative GDSII layer index",
      description: "GDSII LAYER index -99 is outside valid 0..65535 stream range (GDS3001)",
      category: "physics",
      code: "GDS3001",
      anchor: {
        fallbackRegex: /^ENDSTR\b/m,
        position: "before",
        snippet: "  BOUNDARY\n  LAYER -99\n  DATATYPE 0\n  XY 0: 0  100: 0  100: 100  0: 0\n  ENDEL\n",
      },
    },
    {
      id: "dangling-sref",
      title: "SREF references missing structure",
      description: "Structure reference targets undeclared cell MISSING_SUBCELL (GDS2002)",
      category: "semantic",
      code: "GDS2002",
      anchor: {
        fallbackRegex: /^ENDSTR\b/m,
        position: "before",
        snippet: "  SREF\n  SNAME MISSING_SUBCELL\n  XY 0: 0\n  ENDEL\n",
      },
    },
    {
      id: "missing-endel",
      title: "Unclosed GDSII structure missing ENDEL/ENDSTR",
      description: "BOUNDARY element omits XY coordinates, ENDEL, and ENDSTR (GDS1001)",
      category: "syntax",
      code: "GDS1001",
      anchor: {
        fallbackRegex: /^ENDLIB\b/m,
        position: "before",
        snippet: "BGNSTR\nSTRNAME BROKEN_CELL\n  BOUNDARY\n  LAYER 1\n",
      },
    },
  ],

  cif: [
    {
      id: "dangling-symbol-call",
      title: "CIF Call references undefined symbol",
      description: "Call C 999 invokes symbol number not defined via DS (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^E\s*$/m,
        position: "before",
        snippet: "C 999 T 500 500;\n",
      },
    },
    {
      id: "negative-box-dim",
      title: "Negative CIF box width",
      description: "Box primitive specifies non-physical negative length -200 (CIF-GEOM)",
      category: "physics",
      code: "CIF-GEOM",
      anchor: {
        fallbackRegex: /^DF;\s*$/m,
        position: "before",
        snippet: "  B -200 100 0 0;\n",
      },
    },
    {
      id: "zero-scale-denom",
      title: "Zero denominator in CIF symbol scaling",
      description: "DS 2 10/0 divides database units by zero denominator (CIF-SCALE)",
      category: "physics",
      code: "CIF-SCALE",
      anchor: {
        fallbackRegex: /^E\s*$/m,
        position: "before",
        snippet: "DS 2 10/0;\nDF;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "Missing CIF command semicolon",
      description: "CIF Call statement omits required semicolon terminator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^E\s*$/m,
        position: "before",
        snippet: "C 1 T 100 100\n",
      },
    },
  ],

  gerber: [
    {
      id: "undefined-aperture",
      title: "Selects undefined Gerber aperture D99",
      description: "Aperture code D99 was never defined via %ADD99...*% (GBR-APER)",
      category: "semantic",
      code: "GBR-APER",
      anchor: {
        fallbackRegex: /^M02\*\s*$/m,
        position: "before",
        snippet: "D99*\nX15000000Y15000000D03*\n",
      },
    },
    {
      id: "negative-aperture-dim",
      title: "Negative Gerber aperture diameter",
      description: "Circle aperture %ADD12C,-0.2500*% specifies negative diameter (GBR-DIM)",
      category: "physics",
      code: "GBR-DIM",
      anchor: {
        fallbackRegex: /^G04\b/m,
        position: "before",
        snippet: "%ADD12C,-0.2500*%\n",
      },
    },
    {
      id: "missing-block-asterisk",
      title: "Missing Gerber block delimiter '*'",
      description: "Coordinate flash command omits end-of-block asterisk (GBR-SYNTAX)",
      category: "syntax",
      code: "GBR-SYNTAX",
      anchor: {
        fallbackRegex: /^M02\*\s*$/m,
        position: "before",
        snippet: "X10000000Y10000000D03\n",
      },
    },
    {
      id: "unclosed-extended-param",
      title: "Unclosed Gerber extended parameter '%'",
      description: "Aperture macro definition omits closing '%' delimiter (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^M02\*\s*$/m,
        position: "before",
        snippet: "%ADD13C,0.5000*\n",
      },
    },
  ],
};
