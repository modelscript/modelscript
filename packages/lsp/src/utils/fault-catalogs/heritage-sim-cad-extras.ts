// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../fault-catalog-types.js";

/**
 * Multi-fault catalog entries for the 33 missing heritage simulation, EDA/HDL,
 * CAD/CAM, aerospace/orbital, structural FEA, quantum chemistry, and scientific
 * computing languages.
 */
export const HERITAGE_SIM_CAD_EXTRAS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  ada: [
    {
      id: "constant-assignment",
      title: "Assignment to Ada constant object",
      description: "Attempts to reassign constant Real value K_Const inside procedure (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet:
          "\nprocedure Fault_Proc is\n  K_Const : constant Float := 1.0;\nbegin\n  K_Const := 2.0;\nend Fault_Proc;",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undeclared Ada identifier",
      description: "References undeclared signal Missing_Actuator in assignment (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nfunction Fault_Fn return Float is begin return Missing_Actuator; end Fault_Fn;",
      },
    },
    {
      id: "mismatched-end-label",
      title: "Mismatched Ada end label",
      description: "Declares package body whose end label mismatches package header (M1003)",
      category: "syntax",
      code: "M1003",
      anchor: {
        position: "after",
        snippet: "\nprocedure Broken_Ada is begin null; end Wrong_Ada_Label;",
      },
    },
  ],

  algol60: [
    {
      id: "undefined-symbol",
      title: "Undeclared ALGOL 60 identifier",
      description: "Assigns undeclared variable ghost_sum in ALGOL block (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nbegin real x; x := ghost_sum + 1.0; end;",
      },
    },
    {
      id: "value-spec-without-param",
      title: "Orphan ALGOL 60 value specification",
      description: "Specifies 'value ghost_arg;' for parameter absent from procedure heading (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nprocedure Bad_Spec(a); value ghost_arg; real a; begin a := 0.0 end;",
      },
    },
    {
      id: "unbalanced-block",
      title: "Unbalanced ALGOL 60 begin/end block",
      description: "Appends an unclosed 'begin' block missing its matching 'end' (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nbegin integer broken_k; broken_k := 42;",
      },
    },
  ],

  apl: [
    {
      id: "shape-mismatch",
      title: "APL array rank/shape mismatch",
      description: "Adds incompatible 3-element and 2-element vectors triggering LENGTH ERROR (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nfault_vec ← (1 2 3) + (4 5)",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undefined APL symbol reference",
      description: "Evaluates expression referencing unassigned variable MISSING_MATRIX (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nres_fault ← 2 × MISSING_MATRIX",
      },
    },
    {
      id: "unclosed-tradfn",
      title: "Unclosed APL tradfn header",
      description: "Opens a ∇ tradfn definition without closing ∇ delimiter (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\n∇ z ← broken_fn x\nz ← x + 1",
      },
    },
  ],

  ascend: [
    {
      id: "invalid-dof-operation",
      title: "Over-constrained ASCEND DOF FIX",
      description: "Fixes more variables than degrees of freedom in equation model (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nMODEL fault_dof;\n  x, y IS_A real;\n  x + y = 10.0;\n  FIX x; FIX y;\nEND fault_dof;",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undeclared ASCEND model variable",
      description: "Writes equation referencing undeclared stream enthalpy h_missing (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nMODEL fault_ref;\n  q IS_A real;\n  q = h_missing * 2.0;\nEND fault_ref;",
      },
    },
    {
      id: "mismatched-end",
      title: "Mismatched ASCEND MODEL END block",
      description: "Closes MODEL broken_unit with mismatched identifier wrong_unit (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nMODEL broken_unit;\n  p IS_A real;\nEND wrong_unit;",
      },
    },
  ],

  avl: [
    {
      id: "invalid-reference-geometry",
      title: "Non-positive AVL reference chord/span",
      description: "Declares Sref, Cref, Bref with negative reference geometry values (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "replace-match",
        replacePattern: /^12\.0\s+1\.5\s+8\.0/m,
        fallbackRegex: /^12\.0\s+1\.5\s+8\.0/m,
        snippet: "-10.0 -2.0 -8.0",
      },
    },
    {
      id: "duplicate-surface",
      title: "Duplicate AVL lifting surface name",
      description: "Declares two SURFACE blocks with identical name MainWing (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nSURFACE\nMainWing\n8 1.0\nSURFACE\nMainWing\n8 1.0",
      },
    },
    {
      id: "invalid-numeric-data",
      title: "Malformed AVL numeric section record",
      description: "Appends an AVL SECTION record with non-numeric chord token (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nSECTION\n0.0 BAD_Y 0.0 1.0 0.0",
      },
    },
  ],

  blif: [
    {
      id: "undefined-signal",
      title: "Undriven BLIF gate input signal",
      description: "Adds a .names gate driven by undeclared net GHOST_NET (M2002)",
      category: "topology",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n.names GHOST_NET out_fault\n1 1",
      },
    },
    {
      id: "duplicate-signal",
      title: "Duplicate BLIF output driver",
      description: "Declares duplicate .names drivers for output net dup_out (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n.names a dup_out\n1 1\n.names b dup_out\n1 1",
      },
    },
    {
      id: "missing-end",
      title: "Malformed BLIF model missing .end",
      description: "Appends a .model block missing its closing .end directive (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\n.model broken_blif\n.inputs in1\n.outputs out1",
      },
    },
  ],

  bondgraph: [
    {
      id: "invalid-bond-topology",
      title: "Invalid bond graph power-port topology",
      description: "Connects bond directly to undeclared junction J_MISSING (M3001)",
      category: "topology",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nbond R1 -> J_MISSING;",
      },
    },
    {
      id: "invalid-parameter-value",
      title: "Negative bond graph resistance/inertance",
      description: "Declares passive dissipative element R_neg with negative resistance -5.0 (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nelement R_neg : R(r = -5.0);",
      },
    },
    {
      id: "bondgraph-syntax-error",
      title: "Malformed bond graph statement",
      description: "Appends an unterminated bond declaration missing target node and semicolon (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nbond C1 -> ???",
      },
    },
  ],

  csound: [
    {
      id: "duplicate-instrument",
      title: "Duplicate Csound instrument number",
      description: "Defines instrument instr 99 twice in CsInstruments block (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\ninstr 99\n  a1 oscili 0.5, 440\n  out a1\nendin\ninstr 99\n  out 0\nendin",
      },
    },
    {
      id: "invalid-header-consistency",
      title: "Invalid Csound ksmps / sr ratio",
      description: "Declares non-positive sample rate sr = -44100 and ksmps = 0 (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nsr = -44100\nksmps = 0",
      },
    },
    {
      id: "unclosed-instr",
      title: "Unclosed Csound instr block",
      description: "Opens an instr 101 block without a matching endin terminator (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\ninstr 101\n  a2 poscil 0.2, 880",
      },
    },
  ],

  excellon: [
    {
      id: "undefined-tool",
      title: "Excellon drill hit with undefined tool",
      description: "Selects undeclared drill tool T99 before drilling coordinate (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nT99\nX015000Y025000",
      },
    },
    {
      id: "invalid-tool-diameter",
      title: "Non-positive Excellon tool diameter",
      description: "Defines drill tool T88 with negative diameter C-0.035 (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nT88C-0.035",
      },
    },
    {
      id: "excellon-syntax-error",
      title: "Malformed Excellon coordinate command",
      description: "Appends an invalid drill coordinate token violating NC drill syntax (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nX_BAD_COORD_Y???",
      },
    },
  ],

  fasta: [
    {
      id: "duplicate-sequence-id",
      title: "Duplicate FASTA sequence header ID",
      description: "Defines two FASTA records sharing identical accession >SEQ_DUP_01 (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n>SEQ_DUP_01\nATGGCCATTGTA\n>SEQ_DUP_01\nATGGCCATTGTA",
      },
    },
    {
      id: "invalid-residue",
      title: "Invalid IUPAC nucleotide/amino residue",
      description: "Injects illegal residue digits '123' and '?' inside FASTA sequence body (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\n>SEQ_BAD_RES\nATGC123???GGA",
      },
    },
    {
      id: "empty-sequence-id",
      title: "Empty FASTA sequence header",
      description: "Appends a '>' header line missing a sequence identifier (M2002)",
      category: "syntax",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n>\nATGCGATAGC",
      },
    },
  ],

  forth: [
    {
      id: "undefined-word",
      title: "Undefined Forth dictionary word",
      description: "Invokes undeclared Forth word MISSING-WORD inside colon definition (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n: FAULT-CALL ( n -- n ) MISSING-WORD 1+ ;",
      },
    },
    {
      id: "stack-underflow",
      title: "Forth data stack underflow",
      description: "Executes binary stack operator + on empty stack inside definition (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\n: UNDERFLOW-OP ( -- n ) DROP DROP + ;",
      },
    },
    {
      id: "unbalanced-control-flow",
      title: "Unbalanced Forth IF/THEN or colon definition",
      description: "Opens a colon definition ': BROKEN' with unclosed IF and missing ';' (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\n: BROKEN-DEF 1 IF 42 .",
      },
    },
  ],

  gamess: [
    {
      id: "unknown-element",
      title: "Unknown atomic symbol in GAMESS $DATA",
      description: "Declares nonexistent element Zz with invalid nuclear charge in $DATA (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n $DATA\nFaultMolecule\nC1\nZz  999.0  0.0  0.0  0.0\n $END",
      },
    },
    {
      id: "invalid-electron-state",
      title: "Invalid GAMESS spin multiplicity / charge",
      description: "Specifies non-physical multiplicity MULT=-2 in $CONTRL group (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n $CONTRL SCFTYP=RHF RUNTYP=ENERGY MULT=-2 $END",
      },
    },
    {
      id: "unclosed-group",
      title: "Unclosed GAMESS $DATA group",
      description: "Opens a $BASIS input group missing its closing $END marker (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\n $BASIS GBASIS=STO NGAUSS=3",
      },
    },
  ],

  gasp4: [
    {
      id: "invalid-state-index",
      title: "Out-of-range GASP IV state index",
      description: "Assigns state derivative DD(-5) with negative state vector index (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n      SUBROUTINE STATE\n      DD(-5) = -0.1 * SS(1)\n      RETURN\n      END",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undeclared GASP IV array/parameter",
      description: "References undeclared GASP scalar/parameter MISSING_BUF (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n      SUBROUTINE EVNTS(IX)\n      X = MISSING_BUF + 1.0\n      RETURN\n      END",
      },
    },
    {
      id: "unclosed-subroutine",
      title: "Unclosed GASP IV SUBROUTINE block",
      description: "Appends a SUBROUTINE BROKEN block missing its END statement (M3002)",
      category: "syntax",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\n      SUBROUTINE BROKEN_GASP\n      SS(1) = 1.0",
      },
    },
  ],

  hpgl: [
    {
      id: "unknown-command",
      title: "Unknown HP-GL mnemonic command",
      description: "Emits unsupported plotter opcode ZZ100,200; in HP-GL stream (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nZZ100,200;",
      },
    },
    {
      id: "odd-coordinate-count",
      title: "Odd HP-GL coordinate pair count",
      description: "Emits pen-down PD command with 3 coordinates instead of X,Y pairs (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nPD100,200,300;",
      },
    },
    {
      id: "malformed-argument",
      title: "Malformed HP-GL coordinate argument",
      description: "Appends a PU command with non-numeric coordinate and missing semicolon (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nPU100,BAD_Y",
      },
    },
  ],

  idl: [
    {
      id: "invalid-array-alloc",
      title: "Negative IDL array allocation dimension",
      description: "Calls FLTARR(-10, 5) with negative array dimension violating bounds (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nfault_grid = FLTARR(-10, 5)",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undefined IDL symbol or routine",
      description: "References undeclared IDL array MISSING_SPECTRUM in expression (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\ny_fault = MEAN(MISSING_SPECTRUM)",
      },
    },
    {
      id: "unclosed-block",
      title: "Unclosed IDL PRO procedure block",
      description: "Opens an IDL PRO block without a closing END statement (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nPRO broken_idl_proc, x\n  PRINT, x",
      },
    },
  ],

  "lef-def": [
    {
      id: "invalid-geometry",
      title: "Inverted LEF/DEF bounding box geometry",
      description: "Declares RECT with negative width/height coordinates violating physical DRC (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nMACRO FAULT_CELL\n  SIZE -1.0 BY -2.0 ;\nEND FAULT_CELL",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undefined LEF layer reference",
      description: "Places obstruction on undeclared routing layer METAL99 (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nMACRO LAYER_FAULT\n  OBS\n    LAYER METAL99 ;\n    RECT 0.0 0.0 1.0 1.0 ;\n  END\nEND LAYER_FAULT",
      },
    },
    {
      id: "mismatched-end",
      title: "Mismatched LEF MACRO END identifier",
      description: "Closes MACRO BROKEN_PAD with mismatched name WRONG_PAD (M1003)",
      category: "syntax",
      code: "M1003",
      anchor: {
        position: "after",
        snippet: "\nMACRO BROKEN_PAD\n  CLASS CORE ;\nEND WRONG_PAD",
      },
    },
  ],

  lisp: [
    {
      id: "undefined-symbol",
      title: "Undefined Common Lisp function/symbol",
      description: "Calls undeclared symbol missing-solver-fn inside defun (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n(defun fault-fn (x) (missing-solver-fn x))",
      },
    },
    {
      id: "invalid-special-form",
      title: "Malformed Common Lisp special form",
      description: "Uses invalid arity in (let) special form binding list (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n(let (42) (+ x 1))",
      },
    },
    {
      id: "unbalanced-parens",
      title: "Unbalanced Common Lisp S-expression",
      description: "Appends an unclosed Lisp defun S-expression missing closing parentheses (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\n(defun broken-sexpr (a b) (+ a b",
      },
    },
  ],

  matlab: [
    {
      id: "duplicate-function",
      title: "Duplicate MATLAB function definition",
      description: "Defines two local functions named fault_step in the same script (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nfunction y = fault_step(x)\n  y = x;\nend\nfunction y = fault_step(x)\n  y = x + 1;\nend",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undefined MATLAB matrix variable",
      description: "Multiplies state vector by undeclared gain matrix K_MISSING (M2002)",
      category: "type",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nu_fault = -K_MISSING * x_state;",
      },
    },
    {
      id: "unclosed-block",
      title: "Unclosed MATLAB function/for block",
      description: "Opens a MATLAB for loop missing its closing 'end' keyword (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nfor k = 1:10\n  acc = acc + k;",
      },
    },
  ],

  mimic: [
    {
      id: "invalid-fin-limit",
      title: "Invalid MIMIC FIN termination limit",
      description: "Sets negative simulation stop time FIN(T, -10.0) in MIMIC deck (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\n        FIN(T,-10.0)",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undeclared MIMIC block signal",
      description: "Integrates undeclared derivative signal GHOST_ACCEL via INT() (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\n  VEL   INT(GHOST_ACCEL,0.0)",
      },
    },
    {
      id: "mimic-syntax-error",
      title: "Malformed MIMIC operator expression",
      description: "Appends an unclosed MIMIC MUL() block invocation (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\n  BAD   MUL(A, B",
      },
    },
  ],

  omola: [
    {
      id: "unbalanced-system",
      title: "Over-constrained Omola DAE equations",
      description: "Adds redundant equations pinning state x twice in Omola class (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nFaultSystem ISA Model WITH\n  x TYPE Real;\n  x = 1.0;\n  x = 2.0;\nEND;",
      },
    },
    {
      id: "undefined-symbol",
      title: "Undeclared Omola variable reference",
      description: "References undeclared terminal torque tau_missing in equation (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nFaultRef ISA Model WITH\n  y TYPE Real;\n  y = tau_missing;\nEND;",
      },
    },
    {
      id: "unclosed-class",
      title: "Unclosed Omola class definition",
      description: "Opens an Omola class block missing its closing END; (M1003)",
      category: "syntax",
      code: "M1003",
      anchor: {
        position: "after",
        snippet: "\nBrokenOmola ISA Model WITH\n  v TYPE Real;",
      },
    },
  ],

  origen: [
    {
      id: "negative-concentration",
      title: "Negative ORIGEN nuclide concentration",
      description: "Specifies negative U-235 mass -5.0 grams in nuclide input deck (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\n2  922350 -5.0  922380 995.0  0",
      },
    },
    {
      id: "invalid-zai",
      title: "Invalid ORIGEN ZAI nuclide identifier",
      description: "Uses malformed nuclide ZAI code 9999999 exceeding valid Z/A bounds (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n2  9999999 1.0  0",
      },
    },
    {
      id: "origen-syntax-error",
      title: "Malformed ORIGEN depletion card",
      description: "Appends an invalid ORIGEN IRP card with non-numeric irradiation step (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nIRP BAD_DAYS 30.0 1 2 4 2",
      },
    },
  ],

  palasm: [
    {
      id: "undefined-signal",
      title: "Undefined PALASM pin signal in equation",
      description: "Writes Boolean equation referencing undeclared pin UNDEF_PIN (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nOUT_FAULT = IN1 * /UNDEF_PIN",
      },
    },
    {
      id: "duplicate-pin-number",
      title: "Duplicate PALASM IC pin assignment",
      description: "Assigns two signals to the same physical pin 12 on PAL16L8 (M3001)",
      category: "topology",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nPIN 12 SIG_A COMBINATORIAL\nPIN 12 SIG_B COMBINATORIAL",
      },
    },
    {
      id: "palasm-syntax-error",
      title: "Malformed PALASM Boolean equation",
      description: "Appends a PALASM equation with trailing binary operator and missing RHS (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nBROKEN_Q := IN1 * +",
      },
    },
  ],

  pds3: [
    {
      id: "duplicate-keyword",
      title: "Duplicate PDS3 ODL keyword",
      description: "Redeclares PDS_VERSION_ID with invalid value in ODL label (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nPDS_VERSION_ID = PDS99\nPDS_VERSION_ID = PDS3",
      },
    },
    {
      id: "invalid-pds-version",
      title: "Invalid PDS3 label version & record count",
      description: "Declares FILE_RECORDS = -1 violating positive PDS3 table size (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nFILE_RECORDS = -1",
      },
    },
    {
      id: "mismatched-block-end",
      title: "Mismatched PDS3 OBJECT / END_OBJECT",
      description: "Closes OBJECT = IMAGE with mismatched END_OBJECT = TABLE (M1003)",
      category: "syntax",
      code: "M1003",
      anchor: {
        position: "after",
        snippet: "\nOBJECT = IMAGE\n  LINES = 100\nEND_OBJECT = TABLE",
      },
    },
  ],

  plankalkul: [
    {
      id: "read-only-input-target",
      title: "Write to read-only Plankalkül input V_k",
      description: "Assigns into read-only input variable V0 violating Plankalkül semantics (M3002)",
      category: "type",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nV0 := 1",
      },
    },
    {
      id: "undefined-variable",
      title: "Undefined Plankalkül Z_k variable",
      description: "Reads undeclared intermediate variable Z99 in assignment (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\nR0 := Z99 + 1",
      },
    },
    {
      id: "unclosed-plan",
      title: "Unclosed Plankalkül plan block",
      description: "Opens a P99 plan specification without closing END (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nP99 (V0) => (R0)\n  R0 := V0",
      },
    },
  ],

  sap: [
    {
      id: "undefined-joint",
      title: "Undefined SAP2000 structural joint",
      description: "Defines a FRAME connectivity record referencing undeclared joint J999 (M2002)",
      category: "topology",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: '\nTABLE: "CONNECTIVITY - FRAME"\n  Frame=F_FAULT JointI=1 JointJ=J999',
      },
    },
    {
      id: "duplicate-material",
      title: "Duplicate SAP material with negative modulus",
      description: "Redeclares material STEEL_A36 with non-physical E=-29000 ksi (M2004)",
      category: "physics",
      code: "M2004",
      anchor: {
        position: "after",
        snippet:
          '\nTABLE: "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"\n  Material=STEEL_A36 E1=-29000\n  Material=STEEL_A36 E1=29000',
      },
    },
    {
      id: "unterminated-string",
      title: "Unterminated SAP2000 table string",
      description: "Appends a SAP table row with an unclosed quoted string literal (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: '\nTABLE: "UNCLOSED_SAP_TABLE',
      },
    },
  ],

  scpi: [
    {
      id: "unknown-common-command",
      title: "Unknown IEEE 488.2 common command",
      description: "Sends unsupported common command *BOGUS? to SCPI instrument (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n*BOGUS?",
      },
    },
    {
      id: "out-of-range-setpoint",
      title: "Out-of-range SCPI voltage/current setpoint",
      description: "Commands negative frequency :FREQ -1000 HZ violating instrument bounds (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n:SOUR:FREQ -1000 HZ",
      },
    },
    {
      id: "unclosed-string",
      title: "Unterminated SCPI string argument",
      description: "Appends a :DISP:TEXT command with an unclosed string literal (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: '\n:DISP:TEXT "UNCLOSED_SCPI_BANNER',
      },
    },
  ],

  sdf: [
    {
      id: "invalid-delay-triple",
      title: "Negative SDF timing delay triple",
      description: "Specifies negative rise/fall delay (-1.5:0.0:1.0) in IOPATH (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: '\n(CELL (CELLTYPE "INV") (INSTANCE U_NEG) (DELAY (ABSOLUTE (IOPATH A Y (-1.5:0.0:1.0)))))',
      },
    },
    {
      id: "duplicate-instance",
      title: "Duplicate SDF cell instance path",
      description: "Declares duplicate SDF DELAY entries for the same INSTANCE U1 (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: '\n(CELL (CELLTYPE "BUF") (INSTANCE U1))\n(CELL (CELLTYPE "BUF") (INSTANCE U1))',
      },
    },
    {
      id: "unclosed-expression",
      title: "Unclosed SDF S-expression",
      description: "Appends a truncated (CELL ...) block missing closing parentheses (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: '\n(CELL (CELLTYPE "DFF") (INSTANCE U_BROKEN',
      },
    },
  ],

  simula67: [
    {
      id: "undefined-ref-class",
      title: "Undefined Simula 67 REF class",
      description: "Declares REF(MissingProcess) pointer to undeclared simulation class (M2003)",
      category: "type",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\nBEGIN REF(MissingProcess) p_fault; END;",
      },
    },
    {
      id: "discrete-op-outside-simulation",
      title: "Discrete-event HOLD outside Simulation block",
      description: "Invokes HOLD(5.0) outside a Simulation prefixed block context (M3001)",
      category: "semantic",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nBEGIN HOLD(5.0); END;",
      },
    },
    {
      id: "unbalanced-block",
      title: "Unbalanced Simula 67 BEGIN/END block",
      description: "Opens a BEGIN block without its matching END keyword (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nBEGIN INTEGER fault_n; fault_n := 1;",
      },
    },
  ],

  "spice-kernels": [
    {
      id: "invalid-kernel-value",
      title: "Out-of-range SPICE frame/body kernel value",
      description: "Assigns non-physical negative body radius -6378.14 km in PCK kernel (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\n\\begindata\nBODY399_RADII = ( -6378.14, 6378.14, 6356.75 )\n\\begintext",
      },
    },
    {
      id: "duplicate-assignment",
      title: "Duplicate SPICE kernel keyword assignment",
      description: "Redeclares FRAME_FAULT_NAME twice in SPICE text kernel data block (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\n\\begindata\nFRAME_FAULT_ID = 1001\nFRAME_FAULT_ID = 1002\n\\begintext",
      },
    },
    {
      id: "unclosed-vector",
      title: "Unclosed SPICE kernel vector literal",
      description: "Appends a SPICE vector assignment missing its closing ')' parenthesis (M1003)",
      category: "syntax",
      code: "M1003",
      anchor: {
        position: "after",
        snippet: "\n\\begindata\nBROKEN_VEC = ( 1.0, 2.0, 3.0",
      },
    },
  ],

  strudl: [
    {
      id: "undefined-joint",
      title: "Undefined STRUDL structural joint",
      description: "Defines member incidence referencing nonexistent joint 999 (M2003)",
      category: "topology",
      code: "M2003",
      anchor: {
        position: "after",
        snippet: "\nMEMBER INCIDENCES\n99 1 999",
      },
    },
    {
      id: "invalid-material-constant",
      title: "Negative STRUDL Young's modulus E",
      description: "Declares structural steel with non-physical negative E = -2.9E7 (M3001)",
      category: "physics",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nCONSTANTS\nE -2.9E7 ALL",
      },
    },
    {
      id: "strudl-syntax-error",
      title: "Malformed STRUDL joint coordinate card",
      description: "Appends a JOINT COORDINATES row with non-numeric coordinate token (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nJOINT COORDINATES\n88 BAD_X 0.0 0.0",
      },
    },
  ],

  tle: [
    {
      id: "checksum-mismatch",
      title: "NORAD TLE modulo-10 checksum mismatch",
      description: "Appends a 2-line orbital element set with invalid trailing checksum digit (M3001)",
      category: "semantic",
      code: "M3001",
      anchor: {
        position: "after",
        snippet:
          "\n1 25544U 98067A   26100.50000000  .00016717  00000-0  10270-3 0  9990\n" +
          "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563530",
      },
    },
    {
      id: "element-out-of-range",
      title: "Unphysical TLE inclination & eccentricity",
      description: "Appends a TLE set with inclination 245 deg (> 180) and negative mean motion (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        position: "after",
        snippet:
          "\n1 99999U 26001A   26100.50000000  .00000000  00000-0  00000-0 0  0001\n" +
          "2 99999 245.0000 100.0000 0001000  90.0000 180.0000 -5.0000000000001",
      },
    },
    {
      id: "invalid-line-length",
      title: "Malformed TLE truncated line length",
      description: "Appends a truncated Line 1 TLE record shorter than 69 characters (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\n1 99998U TRUNCATED_TLE_LINE",
      },
    },
  ],

  vtk: [
    {
      id: "count-mismatch",
      title: "VTK POINTS count mismatch",
      description: "Declares POINTS 5 float while supplying only 2 3D point tuples (M3001)",
      category: "semantic",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: "\nPOINTS 5 float\n0.0 0.0 0.0\n1.0 0.0 0.0",
      },
    },
    {
      id: "invalid-cell-index",
      title: "Out-of-bounds VTK cell vertex index",
      description: "Declares a CELLS triangle referencing out-of-range point index 9999 (M3002)",
      category: "topology",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nCELLS 1 4\n3 0 1 9999",
      },
    },
    {
      id: "vtk-syntax-error",
      title: "Malformed VTK legacy scalar entry",
      description: "Appends a SCALARS section with non-numeric float token in LOOKUP_TABLE (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nSCALARS fault_temp float 1\nLOOKUP_TABLE default\nNOT_A_FLOAT",
      },
    },
  ],

  zemax: [
    {
      id: "invalid-wavelength",
      title: "Non-positive Zemax wavelength",
      description: "Declares optical wavelength WAVM 1 -0.55 um violating physical positivity (M3002)",
      category: "physics",
      code: "M3002",
      anchor: {
        position: "after",
        snippet: "\nWAVM 1 -0.550000 1.0",
      },
    },
    {
      id: "duplicate-surface",
      title: "Duplicate Zemax sequential surface index",
      description: "Redeclares surface SURF 1 twice in optical prescription (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        position: "after",
        snippet: "\nSURF 1\n  TYPE STANDARD\nSURF 1\n  TYPE STANDARD",
      },
    },
    {
      id: "invalid-numeric-data",
      title: "Malformed Zemax CURV/DISZ operand",
      description: "Appends a SURF 99 block with non-numeric thickness token (M1002)",
      category: "syntax",
      code: "M1002",
      anchor: {
        position: "after",
        snippet: "\nSURF 99\n  CURV 0.05\n  DISZ BAD_THICKNESS",
      },
    },
  ],
};
