// SPDX-License-Identifier: AGPL-3.0-or-later

import type { FaultDefinition } from "../../fault-catalog-types.js";

/**
 * C/Fortran and heritage 1960s-1980s simulation fault catalogs.
 */
export const HERITAGE_SIM_AND_SYSTEMS_FAULTS: Record<string, readonly FaultDefinition[]> = {
  fortran: [
    {
      id: "undeclared-var",
      title: "Undeclared variable under implicit none",
      description: "Assigns to undeclared variable missing_temp (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*end\s+(?:program|subroutine|module)\b/im,
        position: "before",
        snippet: "  missing_temp = 999.0\n",
      },
    },
    {
      id: "mismatched-end-subroutine",
      title: "Mismatched end subroutine block",
      description: "Closing subroutine name MismatchedSub does not match aux_check (M4080)",
      category: "syntax",
      code: "M4080",
      anchor: {
        position: "after",
        snippet: "\nsubroutine aux_check()\nend subroutine MismatchedSub",
      },
    },
    {
      id: "unclosed-do-loop",
      title: "Unclosed DO construct",
      description: "DO loop without matching END DO terminator (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^\s*end\s+(?:program|subroutine|module)\b/im,
        position: "before",
        snippet: "  do i = 1, 10\n",
      },
    },
  ],

  c: [
    {
      id: "unclosed-decl",
      title: "Constant division by zero",
      description: "Divides control output by constant zero in fault_div (M8402)",
      category: "physics",
      code: "M8402",
      anchor: {
        position: "after",
        snippet: "\nint fault_div(int x) { return x / 0; }",
      },
    },
    {
      id: "undeclared-symbol",
      title: "Reference to undeclared identifier",
      description: "Function body uses undeclared variable missing_gain (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        position: "after",
        snippet: "\ndouble fault_eval(double x) { return x * missing_gain; }",
      },
    },
    {
      id: "type-mismatch-return",
      title: "Pointer-to-integer type mismatch",
      description: "Returns string literal from double-returning function (M3001)",
      category: "type",
      code: "M3001",
      anchor: {
        position: "after",
        snippet: '\ndouble fault_type_mismatch(void) { return "bad_return"; }',
      },
    },
  ],

  acsl: [
    {
      id: "undeclared-var",
      title: "Undeclared variable in DERIVATIVE block",
      description: "References undeclared forcing variable unknown_forcing (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*TERMT\b/m,
        position: "before",
        snippet: "      f_ext = unknown_forcing * sin(t)\n",
      },
    },
    {
      id: "negative-time-constant",
      title: "Uninitialized INTEG integrator state",
      description: "First-order integrator y_uninit = INTEG(acc) omits mandatory initial condition (ACSL4001)",
      category: "physics",
      code: "ACSL4001",
      anchor: {
        fallbackRegex: /^\s*END\s*\n\s*TERMT\b/m,
        position: "before",
        snippet: "      y_uninit = INTEG(acc)\n",
      },
    },
    {
      id: "duplicate-constant",
      title: "Duplicate CONSTANT declaration",
      description: "Redeclares natural frequency CONSTANT wn in INITIAL section (M2001)",
      category: "semantic",
      code: "M2001",
      anchor: {
        fallbackRegex: /^\s*x_init\b/m,
        position: "before",
        snippet: "    CONSTANT wn = -4.0\n",
      },
    },
    {
      id: "unclosed-subroutine",
      title: "Unclosed ACSL subroutine header",
      description: "Missing closing parenthesis in SUBROUTINE declaration (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nSUBROUTINE broken_proc(x",
      },
    },
  ],

  csmp: [
    {
      id: "undeclared-input",
      title: "Undeclared variable in CSMP SORT block",
      description: "References undeclared signal MISSING_REF in dynamics (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^TIMER\b/m,
        position: "before",
        snippet: "  ERR_SIG = MISSING_REF - X\n",
      },
    },
    {
      id: "negative-timestep",
      title: "Negative integration step DELT",
      description: "CSMP TIMER integration step DELT must be strictly positive (CSMP-TIMESTEP)",
      category: "physics",
      code: "CSMP-TIMESTEP",
      anchor: {
        fallbackRegex: /^METHOD\b/m,
        position: "before",
        snippet: "TIMER FINTIM = 5.0, DELT = -0.01, OUTDEL = 0.1\n",
      },
    },
    {
      id: "unknown-method",
      title: "Unknown CSMP integration method",
      description: "Integration METHOD UNKNOWN_SOLVER is not a supported CSMP solver (CSMP-METHOD)",
      category: "semantic",
      code: "CSMP-METHOD",
      anchor: {
        fallbackRegex: /^END\b/m,
        position: "before",
        snippet: "METHOD UNKNOWN_SOLVER\n",
      },
    },
    {
      id: "malformed-integrator",
      title: "Unclosed INTGRL function call",
      description: "INTGRL block omits integrand argument and closing parenthesis (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^TIMER\b/m,
        position: "before",
        snippet: "  X_BROKEN = INTGRL(X0,\n",
      },
    },
  ],

  dynamo: [
    {
      id: "undeclared-level",
      title: "Undeclared DYNAMO level variable",
      description: "Auxiliary equation references undeclared level GHOST_LEVEL.K (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^SPEC\b/m,
        position: "before",
        snippet: "A FAULT.K=GHOST_LEVEL.K/CAP\n",
      },
    },
    {
      id: "invalid-subscript",
      title: "Invalid time-postscript on level LHS",
      description: "Level equation assigns to past time .J instead of .K (DYNAMO-TIME)",
      category: "type",
      code: "DYNAMO-TIME",
      anchor: {
        fallbackRegex: /^SPEC\b/m,
        position: "before",
        snippet: "L BAD_SUB.J=BAD_SUB.K+DT*BIRTH.KL\n",
      },
    },
    {
      id: "negative-dt",
      title: "Negative DYNAMO integration interval DT",
      description: "SPEC DT=-0.5 causes backward time integration instability (DYNAMO-DT)",
      category: "physics",
      code: "DYNAMO-DT",
      anchor: {
        position: "after",
        snippet: "\nSPEC DT=-0.5/LENGTH=50/PLTPER=1",
      },
    },
    {
      id: "malformed-equation",
      title: "Incomplete DYNAMO auxiliary equation",
      description: "Auxiliary equation A BROKEN.K= lacks right-hand expression (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        position: "after",
        snippet: "\nA BROKEN.K=",
      },
    },
  ],

  esl: [
    {
      id: "undeclared-var",
      title: "Undeclared variable in ESL DYNAMIC block",
      description: "References undeclared aerodynamic drag coefficient missing_cd (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*END MODEL\b/m,
        position: "before",
        snippet: "    drag = missing_cd * v;\n",
      },
    },
    {
      id: "type-mismatch",
      title: "Duplicate variable declaration in ESL MODEL",
      description: "Redeclares state variable h as INTEGER inside MODEL Bouncer (ESL2001)",
      category: "type",
      code: "ESL2001",
      anchor: {
        fallbackRegex: /^\s*INITIAL\b/m,
        position: "before",
        snippet: "    INTEGER: h;\n",
      },
    },
    {
      id: "missing-end-if",
      title: "Missing END_IF in ESL discontinuity",
      description: "Conditional reset statement omits closing END_IF keyword (M1001)",
      category: "syntax",
      code: "M1001",
      anchor: {
        fallbackRegex: /^\s*END MODEL\b/m,
        position: "before",
        snippet: "    IF h < 0.0 THEN h := 0.0;\n",
      },
    },
    {
      id: "mismatched-end-model",
      title: "Mismatched END MODEL identifier",
      description: "Closing model name GhostModel does not match Bouncer (M2005)",
      category: "syntax",
      code: "M2005",
      anchor: {
        position: "after",
        snippet: "\nEND MODEL GhostModel",
      },
    },
  ],

  gpss: [
    {
      id: "unpaired-seize-release",
      title: "Unpaired SEIZE without RELEASE",
      description: "Transaction seizes GHOST_DRILL without a matching RELEASE block (GPSS-FACILITY)",
      category: "topology",
      code: "GPSS-FACILITY",
      anchor: {
        fallbackRegex: /^\s*TERMINATE\b/m,
        position: "before",
        snippet: "       SEIZE    GHOST_DRILL\n",
      },
    },
    {
      id: "negative-advance-mean",
      title: "Negative GPSS ADVANCE service time",
      description: "ADVANCE mean duration -12 cannot be negative (GPSS-TIME)",
      category: "physics",
      code: "GPSS-TIME",
      anchor: {
        fallbackRegex: /^\s*TERMINATE\b/m,
        position: "before",
        snippet: "       ADVANCE  -12,4\n",
      },
    },
    {
      id: "depart-unknown-queue",
      title: "DEPART references undeclared queue",
      description: "Transaction departs UNDECLARED_Q without matching QUEUE entry (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^\s*TERMINATE\b/m,
        position: "before",
        snippet: "       DEPART   UNDECLARED_Q\n",
      },
    },
    {
      id: "missing-operand",
      title: "Invalid GPSS GENERATE spread exceeding mean",
      description: "GENERATE 5,10 specifies spread 10 > mean interarrival 5 (GPSS5001)",
      category: "physics",
      code: "GPSS5001",
      anchor: {
        position: "after",
        snippet: "\n       GENERATE 5,10",
      },
    },
  ],

  simscript: [
    {
      id: "undeclared-resource",
      title: "REQUEST on undeclared SIMSCRIPT resource",
      description: "Requests resource MISSING_CRANE not listed in PREAMBLE RESOURCES (M2003)",
      category: "semantic",
      code: "M2003",
      anchor: {
        fallbackRegex: /^\s*START SIMULATION\b/m,
        position: "before",
        snippet: "  REQUEST 1 OF MISSING_CRANE(1)\n",
      },
    },
    {
      id: "undeclared-process",
      title: "ACTIVATE undeclared process",
      description: "Activates PHANTOM_TUG not declared in PREAMBLE PROCESSES (M2002)",
      category: "semantic",
      code: "M2002",
      anchor: {
        fallbackRegex: /^\s*START SIMULATION\b/m,
        position: "before",
        snippet: "  ACTIVATE A PHANTOM_TUG NOW\n",
      },
    },
    {
      id: "negative-resource-units",
      title: "Negative resource capacity U.BERTH",
      description: "Resource capacity U.BERTH(1) cannot be negative (SIM-RES)",
      category: "physics",
      code: "SIM-RES",
      anchor: {
        fallbackRegex: /^\s*START SIMULATION\b/m,
        position: "before",
        snippet: "  LET U.BERTH(1) = -3\n",
      },
    },
    {
      id: "unclosed-routine",
      title: "Invalid SIMSCRIPT routine statement syntax",
      description: "ROUTINE BROKEN_RTN contains unrecognized statement BAD_SYNTAX_CARD (SIMS1001)",
      category: "syntax",
      code: "SIMS1001",
      anchor: {
        position: "after",
        snippet: "\nROUTINE BROKEN_RTN\n  BAD_SYNTAX_CARD",
      },
    },
  ],

  slam: [
    {
      id: "undeclared-state-index",
      title: "Out-of-range SLAM continuous state index",
      description: "Differential equation DD(99) exceeds CONTINUOUS state count 2 (SLAM-STATE)",
      category: "semantic",
      code: "SLAM-STATE",
      anchor: {
        fallbackRegex: /^NETWORK;/m,
        position: "before",
        snippet: "DD(99) = -0.5 * SS(99);\n",
      },
    },
    {
      id: "negative-queue-capacity",
      title: "Negative SLAM QUEUE initial/max capacity",
      description: "NETWORK QUEUE(2) specifies negative initial count and capacity (SLAM-QUEUE)",
      category: "physics",
      code: "SLAM-QUEUE",
      anchor: {
        fallbackRegex: /^\s*FIN;/m,
        position: "before",
        snippet: "  QUEUE(2), -5, -1;\n",
      },
    },
    {
      id: "negative-step-size",
      title: "Negative CONTINUOUS integration step",
      description: "Minimum step size DTMIN=-0.01 must be strictly positive (SLAM-DT)",
      category: "physics",
      code: "SLAM-DT",
      anchor: {
        fallbackRegex: /^INTLC,/m,
        position: "before",
        snippet: "CONTINUOUS, 2, 1, -0.01, 0.1, 0.1;\n",
      },
    },
    {
      id: "missing-semicolon",
      title: "AWAIT references undeclared SLAM resource",
      description: "NETWORK AWAIT(1) node references undeclared resource MISSING_RES (SLAM2001)",
      category: "semantic",
      code: "SLAM2001",
      anchor: {
        fallbackRegex: /^ENDNETWORK;/m,
        position: "before",
        snippet: "  AWAIT(1), MISSING_RES;\n",
      },
    },
  ],
};
