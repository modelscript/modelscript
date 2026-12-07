// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import type { CorpusSplit, DpoRole, QaBranchOutcome, QaStatus, WikiTier } from "../services/encyclopedia-types.js";
import { getWikiArticleBySlug, indexWikiArticle } from "../services/wiki-transclusion.js";

export interface SeedEncyclopediaSummary {
  articles: number;
  qaThreads: number;
  traces: number;
}

interface SeedWikiArticleSpec {
  slug: string;
  domain: string;
  title: string;
  summary: string;
  split: CorpusSplit;
  tier: WikiTier;
  license: string;
  citations: string[];
  bodyMd: string;
}

interface SeedQaAnswerSpec {
  id: string;
  branchId?: string | null;
  bodyMd: string;
  codePatch: string | null;
  isAccepted: boolean;
  isCompilerVerified: boolean;
  gateCertificate: Record<string, unknown> | null;
  upvotes: number;
  downvotes: number;
  dpoRole: DpoRole;
}

interface SeedQaBranchSpec {
  id: string;
  parentBranchId?: string | null;
  branchTitle: string;
  questionDeltaMd: string;
  answerMd: string;
  codePatch: string | null;
  verificationGate: Record<string, unknown> | null;
  outcome: QaBranchOutcome;
  upvotes: number;
}

interface SeedQaThreadSpec {
  id: string;
  wikiSlug: string;
  domain: string;
  title: string;
  bodyMd: string;
  mreCode: string;
  dialect: string;
  tags: string[];
  status: QaStatus;
  acceptedAnswerId: string;
  upvotes: number;
  variantCount: number;
  split: CorpusSplit;
  sourceModels: string[];
  answers: SeedQaAnswerSpec[];
  branches: SeedQaBranchSpec[];
}

interface SeedAiTraceSpec {
  traceId: string;
  sessionId: string;
  dialect: string;
  modelRef: string;
  redactedPrompt: string;
  responseText: string;
  editOutcome: "none" | "accepted" | "reverted" | "manual_fixed";
  userFixedCode: string | null;
  userRating: "up" | "down" | null;
  failureTags: string[];
  gateInitial: Record<string, unknown>;
  gateFinal: Record<string, unknown>;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Seeds the Federated Engineering Encyclopedia sample corpus:
 *  - 4 cross-linked wiki articles (including cross-domain transclusion & #derivation anchor)
 *  - 3 branched Stack Overflow Q&A threads with chosen/rejected DPO answers & verified/pitfall branches
 *  - 6 public training-opted-in AI interaction traces across 2 recurring issues for clustering
 *
 * Idempotent: safe to run repeatedly on dev startup or in tests.
 */
export function seedEncyclopediaCorpus(database: LibraryDatabase): SeedEncyclopediaSummary {
  const firstUserRow = database.db.prepare(`SELECT id FROM users ORDER BY id ASC LIMIT 1`).get() as
    { id: number } | undefined;
  const authorId = firstUserRow?.id ?? null;

  // ── 1. Federated Wiki Articles ────────────────────────────────────────────
  // Index `back-calculation-proof` before `pid-anti-windup` so the transclusion
  // resolves immediately with `status = 'ok'` and provenance metadata.
  const articleSpecs: SeedWikiArticleSpec[] = [
    {
      slug: "control-theory/back-calculation-proof",
      domain: "control-theory",
      title: "Back-Calculation Anti-Windup Stability Proof",
      summary:
        "Lyapunov-based tracking proof showing how back-calculation feedback bounds integrator state during actuator saturation.",
      split: "pretrain",
      tier: "peer_reviewed",
      license: "CC-BY-SA-4.0",
      citations: ["doi:10.1109/MCS.2006.1636313"],
      bodyMd: [
        "# Back-Calculation Anti-Windup Stability Proof",
        "",
        "## Overview",
        "",
        "Actuator saturation introduces a memoryless sector nonlinearity $\\operatorname{sat}(v)$ between the controller output $v(t)$ and the plant input $u(t) = \\operatorname{sat}(v(t))$. Without feedback from the saturation residual $e_s(t) = u(t) - v(t)$, the integral state continues accumulating error while the actuator is pinned at its limits.",
        "",
        "## Derivation",
        "",
        "Consider a parallel PID controller with proportional gain $K_p$, integral time $T_i$, derivative time $T_d$, and tracking time constant $T_t > 0$. Defining the unsaturated command $v(t) = K_p e(t) + x_i(t) + u_d(t)$, the back-calculation integrator dynamics are:",
        "",
        "$$\\dot{x}_i(t) = \\frac{K_p}{T_i} e(t) + \\frac{1}{T_t}\\bigl(u(t) - v(t)\\bigr)$$",
        "",
        "When the actuator saturates at an upper bound $u_{\\max}$ (so $u(t) = u_{\\max}$ and $v(t) > u_{\\max}$), substituting $v(t) = K_p e(t) + x_i(t) + u_d(t)$ yields an exponentially stable linear ODE in $x_i(t)$:",
        "",
        "$$\\dot{x}_i(t) + \\frac{1}{T_t} x_i(t) = \\frac{1}{T_t}\\bigl(u_{\\max} - K_p e(t) - u_d(t)\\bigr) + \\frac{K_p}{T_i} e(t)$$",
        "",
        "Because $T_t > 0$, the homogeneous eigenvalue $\\lambda = -1/T_t < 0$ drives $x_i(t)$ toward the equilibrium where $v(t) \\to u_{\\max}$ with time constant $T_t$, preventing unbounded integral windup.",
        "",
        "## Tuning Guidelines",
        "",
        "For PI control without derivative action, standard practice selects $T_t = T_i$. When derivative action is active, choosing $T_t = \\sqrt{T_i T_d}$ balances fast desaturation against noise amplification.",
      ].join("\n"),
    },
    {
      slug: "control-theory/pid-anti-windup",
      domain: "control-theory",
      title: "PID Anti-Windup Control & Actuator Saturation",
      summary:
        "Design, mathematical derivation, and Modelica LimPID implementation of back-calculation and conditional-integration anti-windup schemes.",
      split: "pretrain",
      tier: "peer_reviewed",
      license: "CC-BY-SA-4.0",
      citations: ["doi:10.1109/MCS.2006.1636313"],
      bodyMd: [
        "# PID Anti-Windup Control & Actuator Saturation",
        "",
        "## Overview",
        "",
        "Industrial control loops routinely encounter physical actuator limits such as valve travel bounds, motor current limits, or thermal power ceilings. When a standard linear PID controller drives a saturated actuator, integrator windup causes large overshoot and sluggish recovery once the setpoint error reverses sign.",
        "",
        "## Anti-Windup Architecture",
        "",
        "The **Modelica Standard Library** (`Modelica.Blocks.Continuous.LimPID`) implements back-calculation tracking with anti-windup gain $1/T_t$, parameterized via `Ni = T_t / T_i` so that $T_t = N_i T_i$.",
        "",
        "$$u(t) = \\operatorname{clamp}\\!\\left(K_p\\left(w_p y_{\\text{sp}}(t) - y(t)\\right) + x_i(t) + x_d(t),\\; u_{\\min},\\; u_{\\max}\\right)$$",
        "",
        "![[wiki:control-theory/back-calculation-proof#derivation]]",
        "",
        "## Modelica Implementation",
        "",
        "The following self-contained Modelica model demonstrates steady-state initialization (`Init.SteadyState`) with bounded actuator saturation and back-calculation tracking:",
        "",
        "```modelica",
        "model SaturatedLoopWithLimPID",
        "  import Modelica.Blocks.Continuous.LimPID;",
        "  import Modelica.Blocks.Sources.Step;",
        "  import Modelica.Blocks.Types.Init;",
        "  Step setpoint(height = 1.5, startTime = 0.5);",
        "  LimPID controller(",
        "    k = 2.5,",
        "    Ti = 0.8,",
        "    Td = 0.1,",
        "    yMax = 1.0,",
        "    yMin = -1.0,",
        "    Ni = 0.9,",
        "    initType = Init.SteadyState",
        "  );",
        "  Real y(start = 0.0, fixed = true);",
        "equation",
        "  connect(setpoint.y, controller.u_s);",
        "  controller.u_m = y;",
        "  der(y) = -0.5 * y + controller.y;",
        "end SaturatedLoopWithLimPID;",
        "```",
        "",
        "## Related Systems",
        "",
        "For nonlinear feedback oscillators requiring stiff-solver step control alongside controller saturation, see [Chua's Circuit](/wiki/electrical/chua-circuit).",
      ].join("\n"),
    },
    {
      slug: "electrical/chua-circuit",
      domain: "electrical",
      title: "Chua's Circuit & Piecewise-Linear Chaotic Attractors",
      summary:
        "Canonical third-order autonomous chaotic circuit with double-scroll dynamics, Modelica DAE formulation, and SPICE netlist.",
      split: "pretrain",
      tier: "compiled",
      license: "CC-BY-SA-4.0",
      citations: ["doi:10.1109/TCS.1986.1085869"],
      bodyMd: [
        "# Chua's Circuit & Piecewise-Linear Chaotic Attractors",
        "",
        "## Overview",
        "",
        "Chua's circuit is the simplest autonomous electronic oscillator exhibiting double-scroll chaos. It consists of two linear capacitors ($C_1, C_2$), one linear inductor ($L$), one linear resistor ($R$), and a single locally active piecewise-linear negative resistor known as **Chua's diode** ($N_R$).",
        "",
        "## Governing State Equations",
        "",
        "In terms of capacitor voltages $v_1, v_2$ and inductor current $i_L$, Kirchhoff's laws yield:",
        "",
        "$$C_1 \\frac{dv_1}{dt} = \\frac{v_2 - v_1}{R} - g(v_1), \\qquad C_2 \\frac{dv_2}{dt} = \\frac{v_1 - v_2}{R} + i_L, \\qquad L \\frac{di_L}{dt} = -v_2$$",
        "",
        "where the piecewise-linear $v$–$i$ characteristic of Chua's diode is:",
        "",
        "$$g(v_1) = G_b v_1 + \\frac{1}{2}(G_a - G_b)\\bigl(|v_1 + B_p| - |v_1 - B_p|\\bigr)$$",
        "",
        "## Modelica Reference Model",
        "",
        "Note the `noEvent(...)` or smooth state-event handling around $|v_1 \\pm B_p|$ to avoid chattering during stiff DAE integration:",
        "",
        "```modelica",
        "model ChuaCircuitReference",
        "  parameter Real C1 = 10.0e-9;",
        "  parameter Real C2 = 100.0e-9;",
        "  parameter Real L = 18.0e-3;",
        "  parameter Real G = 1 / 1800.0;",
        "  parameter Real Ga = -0.757576e-3;",
        "  parameter Real Gb = -0.409091e-3;",
        "  parameter Real Bp = 1.0;",
        "  Real v1(start = 0.15, fixed = true);",
        "  Real v2(start = 0.0, fixed = true);",
        "  Real iL(start = 0.0, fixed = true);",
        "  Real g_v1;",
        "equation",
        "  g_v1 = Gb * v1 + 0.5 * (Ga - Gb) * (abs(v1 + Bp) - abs(v1 - Bp));",
        "  C1 * der(v1) = G * (v2 - v1) - g_v1;",
        "  C2 * der(v2) = G * (v1 - v2) + iL;",
        "  L * der(iL) = -v2;",
        "end ChuaCircuitReference;",
        "```",
        "",
        "## Equivalent SPICE Netlist",
        "",
        "```spice",
        "* Chua's Circuit Double-Scroll Oscillator",
        ".subckt chua_diode vp vn",
        "Bnr vp vn I = -0.409091m*V(vp,vn) - 0.1742425m*(abs(V(vp,vn)+1)-abs(V(vp,vn)-1))",
        ".ends chua_diode",
        "C1 v1 0 10n IC=0.15",
        "C2 v2 0 100n IC=0",
        "R1 v1 v2 1.8k",
        "L1 v2 0 18m IC=0",
        "Xnr v1 0 chua_diode",
        ".tran 1u 20m uic",
        ".end",
        "```",
        "",
        "## Cross-Domain Links",
        "",
        "When stabilizing chaotic oscillations via closed-loop feedback, bounded actuator strategies such as [PID Anti-Windup Control & Actuator Saturation](/wiki/control-theory/pid-anti-windup) prevent integrator saturation during trajectory capture.",
      ].join("\n"),
    },
    {
      slug: "thermodynamics/rankine-cycle",
      domain: "thermodynamics",
      title: "Ideal & Superheated Rankine Steam Power Cycle",
      summary:
        "Thermodynamic cycle analysis, enthalpy-entropy balances, and thermal efficiency derivation for subcritical steam turbines.",
      split: "pretrain",
      tier: "gold",
      license: "CC-BY-4.0",
      citations: ["doi:10.1016/j.energy.2018.04.112"],
      bodyMd: [
        "# Ideal & Superheated Rankine Steam Power Cycle",
        "",
        "## Overview",
        "",
        "The Rankine cycle is the foundational closed vapor power cycle converting thermal energy into shaft work across steam power plants, concentrated solar collectors, and organic Rankine cycle (ORC) waste-heat recovery units.",
        "",
        "## First & Second Law Energy Balance",
        "",
        "For steady-flow components with negligible kinetic and potential energy changes, specific work and heat interactions per unit mass flow $\\dot{m}$ are:",
        "",
        "$$w_{\\text{pump}} = h_2 - h_1 \\approx v_1 (p_2 - p_1), \\qquad q_{\\text{in}} = h_3 - h_2, \\qquad w_{\\text{turb}} = h_3 - h_4$$",
        "",
        "The net cycle thermal efficiency $\\eta_{\\text{th}}$ and back-work ratio $\\text{BWR}$ are given by:",
        "",
        "$$\\eta_{\\text{th}} = \\frac{w_{\\text{turb}} - w_{\\text{pump}}}{q_{\\text{in}}} = 1 - \\frac{h_4 - h_1}{h_3 - h_2}, \\qquad \\text{BWR} = \\frac{w_{\\text{pump}}}{w_{\\text{turb}}}$$",
        "",
        "## Modelica Steady-Flow Cycle Model",
        "",
        "```modelica",
        "model IdealRankineCycleBalance",
        "  parameter Real etaPump = 0.85;",
        "  parameter Real etaTurb = 0.88;",
        '  parameter Real h1 = 191.81e3 "Saturated liquid at 10 kPa [J/kg]";',
        '  parameter Real v1 = 0.00101 "Specific volume at condenser exit [m3/kg]";',
        "  parameter Real p1 = 10.0e3;",
        "  parameter Real p2 = 8.0e6;",
        '  parameter Real h3 = 3399.5e3 "Superheated steam at 8 MPa, 500 C [J/kg]";',
        '  parameter Real h4s = 2115.0e3 "Isentropic turbine exit enthalpy [J/kg]";',
        "  Real h2;",
        "  Real h4;",
        "  Real wNet;",
        "  Real qIn;",
        "  Real etaTh;",
        "equation",
        "  h2 = h1 + v1 * (p2 - p1) / etaPump;",
        "  h4 = h3 - etaTurb * (h3 - h4s);",
        "  wNet = (h3 - h4) - (h2 - h1);",
        "  qIn = h3 - h2;",
        "  etaTh = wNet / qIn;",
        "end IdealRankineCycleBalance;",
        "```",
        "",
        "## Superheating & Moisture Constraints",
        "",
        "Raising turbine inlet temperature at constant boiler pressure increases the average heat-addition temperature and keeps turbine exit vapor quality $x_4 \\ge 0.88$, protecting last-stage blades from droplet erosion.",
      ].join("\n"),
    },
  ];

  let articles = 0;
  for (const spec of articleSpecs) {
    const existing = getWikiArticleBySlug(database, spec.slug);
    indexWikiArticle(database, {
      slug: spec.slug,
      domain: spec.domain,
      title: spec.title,
      summary: spec.summary,
      bodyMd: spec.bodyMd,
      split: spec.split,
      tier: spec.tier,
      license: spec.license,
      citations: spec.citations,
      isAiAssisted: false,
    });
    if (!existing) {
      articles += 1;
    }
  }

  // ── 2. Branched Stack Overflow Q&A Threads ───────────────────────────────
  const qaSpecs: SeedQaThreadSpec[] = [
    {
      id: "qa_seed_pid_anti_windup",
      wikiSlug: "control-theory/pid-anti-windup",
      domain: "control-theory",
      title: "Why does LimPID fail DAE steady-state initialization when Ni is omitted or set to zero?",
      bodyMd:
        "When connecting `Modelica.Blocks.Continuous.LimPID` with `initType = Init.SteadyState` to a plant whose actuator hits `yMax`, omitting `Ni` or leaving anti-windup disabled causes a singular Jacobian at `t = 0`.\n\nHow should `Ni`, `initType`, and `yMax` be configured so steady-state initialization converges cleanly?",
      mreCode: [
        "model BrokenLimPidInit",
        "  Modelica.Blocks.Continuous.LimPID pid(k=2, Ti=0.5, yMax=1.0, yMin=-1.0, Ni=0);",
        "  Real y;",
        "equation",
        "  pid.u_s = 2.0;",
        "  pid.u_m = y;",
        "  der(y) = -y + pid.y;",
        "end BrokenLimPidInit;",
      ].join("\n"),
      dialect: "modelica",
      tags: ["modelica", "control-theory", "LimPID", "anti-windup", "initialization"],
      status: "verified",
      acceptedAnswerId: "ans_seed_pid_chosen",
      upvotes: 42,
      variantCount: 3,
      split: "sft",
      sourceModels: ["claude-sonnet-4", "gpt-4o"],
      answers: [
        {
          id: "ans_seed_pid_chosen",
          bodyMd:
            "In `LimPID`, the back-calculation tracking time constant is $T_t = N_i \\cdot T_i$, which divides by `Ni` in the anti-windup feedback gain `1/(Ni*Ti)`. Setting `Ni > 0` (typically `0.9` for PI loops or `sqrt(Td/Ti)` for PID) and selecting `Init.InitialOutput` when starting saturated avoids a zero divisor and conflicting steady-state constraints.",
          codePatch: [
            "model FixedLimPidInit",
            "  import Modelica.Blocks.Types.Init;",
            "  Modelica.Blocks.Continuous.LimPID pid(",
            "    k = 2.0,",
            "    Ti = 0.5,",
            "    Ni = 0.9,",
            "    yMax = 1.0,",
            "    yMin = -1.0,",
            "    initType = Init.InitialOutput,",
            "    y_start = 0.0",
            "  );",
            "  Real y(start = 0.0, fixed = true);",
            "equation",
            "  pid.u_s = 2.0;",
            "  pid.u_m = y;",
            "  der(y) = -y + pid.y;",
            "end FixedLimPidInit;",
          ].join("\n"),
          isAccepted: true,
          isCompilerVerified: true,
          gateCertificate: {
            passed: true,
            gates: { gate1Syntax: true, gate2Structure: true },
            diagnostics: [],
          },
          upvotes: 38,
          downvotes: 0,
          dpoRole: "chosen",
        },
        {
          id: "ans_seed_pid_rejected",
          bodyMd:
            "Set `Ni = 0` and increase `k` to `100` while forcing `der(y) = 0` in an `initial equation` section so the solver clamps `pid.y` automatically.",
          codePatch: [
            "model BadLimPidInit",
            "  Modelica.Blocks.Continuous.LimPID pid(k = 100, Ti = 0.5, Ni = 0);",
            "  Real y;",
            "initial equation",
            "  der(y) = 0;",
            "equation",
            "  der(y) = -y + pid.y;",
            "end BadLimPidInit;",
          ].join("\n"),
          isAccepted: false,
          isCompilerVerified: false,
          gateCertificate: {
            passed: false,
            gates: { gate1Syntax: true, gate2Structure: false },
            diagnostics: [
              "Ni = 0 causes division by zero in tracking gain 1/(Ni*Ti) and overdetermined initial equation.",
            ],
          },
          upvotes: 1,
          downvotes: 11,
          dpoRole: "rejected",
        },
      ],
      branches: [
        {
          id: "br_seed_pid_verified",
          branchTitle: "PID with derivative action active (Td > 0)",
          questionDeltaMd: "What value of `Ni` should be used when `Td > 0` and sensor noise is present?",
          answerMd:
            "When derivative action is enabled (`Td > 0`), set `Ni = sqrt(Td / Ti)` (so $T_t = \\sqrt{T_i T_d}$) and enable `Nd = 10` derivative filtering to prevent high-frequency noise from kicking the tracking loop.",
          codePatch: [
            "model PidWithDerivativeTracking",
            "  Modelica.Blocks.Continuous.LimPID pid(k = 2.5, Ti = 0.8, Td = 0.2, Nd = 10, Ni = 0.5, yMax = 1.0, yMin = -1.0);",
            "  Real y(start = 0.0, fixed = true);",
            "equation",
            "  pid.u_s = 1.2;",
            "  pid.u_m = y;",
            "  der(y) = -0.5 * y + pid.y;",
            "end PidWithDerivativeTracking;",
          ].join("\n"),
          verificationGate: { passed: true, gates: { gate1Syntax: true, gate2Structure: true }, diagnostics: [] },
          outcome: "verified_solution",
          upvotes: 19,
        },
        {
          id: "br_seed_pid_verified_child",
          parentBranchId: "br_seed_pid_verified",
          branchTitle: "Nested: Setpoint weighting (wp = 0.2) to prevent proportional kick",
          questionDeltaMd: "How do we combine derivative tracking with setpoint step smoothing?",
          answerMd:
            "Set `wp = 0.2` and `wd = 0.0` (derivative on measurement only) alongside `Ni = sqrt(Td / Ti)` so step setpoint changes do not saturate the actuator instantaneously.",
          codePatch: null,
          verificationGate: { passed: true, gates: { gate1Syntax: true, gate2Structure: true }, diagnostics: [] },
          outcome: "verified_solution",
          upvotes: 11,
        },
        {
          id: "br_seed_pid_pitfall",
          branchTitle: "Pitfall: Init.SteadyState with saturated setpoint step at t = 0",
          questionDeltaMd: "Why does `Init.SteadyState` fail if `u_s = 2.0` exceeds plant gain * `yMax` at `t = 0`?",
          answerMd:
            "If the steady-state plant output cannot match `u_s` while `pid.y` is clipped at `yMax`, no equilibrium exists with `der(x_i) = 0` unless back-calculation absorbs the residual. Always initialize on an unsaturated operating point or use `Init.InitialOutput` before applying a saturating step.",
          codePatch: null,
          verificationGate: null,
          outcome: "pitfall_negative",
          upvotes: 14,
        },
      ],
    },
    {
      id: "qa_seed_chua_stiff_solver",
      wikiSlug: "electrical/chua-circuit",
      domain: "electrical",
      title: "Fixing Newton convergence failure at piecewise-linear breakpoints in Chua's Circuit",
      bodyMd:
        "Simulating `ChuaCircuitReference` with small `C1 = 10 nF` produces Newton iteration chattering and step-size collapse whenever $v_1(t)$ crosses $\\pm B_p = \\pm 1\\text{ V}$.\n\nHow do we eliminate event chattering and ensure robust stiff integration?",
      mreCode: [
        "model ChuaChattering",
        "  parameter Real C1 = 10e-9, C2 = 100e-9, L = 18e-3, G = 1/1800;",
        "  Real v1(start=0.15, fixed=true), v2(start=0, fixed=true), iL(start=0, fixed=true);",
        "equation",
        "  C1*der(v1) = G*(v2 - v1) - (-0.409e-3*v1 - 0.174e-3*(abs(v1+1) - abs(v1-1)));",
        "  C2*der(v2) = G*(v1 - v2) + iL;",
        "  L*der(iL) = -v2;",
        "end ChuaChattering;",
      ].join("\n"),
      dialect: "modelica",
      tags: ["modelica", "electrical", "chua-circuit", "convergence-failure", "stiff-solver"],
      status: "verified",
      acceptedAnswerId: "ans_seed_chua_chosen",
      upvotes: 31,
      variantCount: 3,
      split: "sft",
      sourceModels: ["claude-sonnet-4", "deepseek-r1"],
      answers: [
        {
          id: "ans_seed_chua_chosen",
          bodyMd:
            "Wrap the `abs(...)` breakpoints or use a $C^1$-smooth hyperbolic approximation $\\sqrt{(v_1 \\pm B_p)^2 + \\epsilon^2}$ (e.g. $\\epsilon = 10^{-4}$), and scale time or use `tolerance = 1e-6` with CVODE/DASSL so the Jacobian remains continuous across $\\pm B_p$.",
          codePatch: [
            "model ChuaSmoothVerified",
            "  parameter Real C1 = 10.0e-9, C2 = 100.0e-9, L = 18.0e-3, G = 1/1800.0;",
            "  parameter Real Ga = -0.757576e-3, Gb = -0.409091e-3, Bp = 1.0, eps = 1.0e-4;",
            "  Real v1(start = 0.15, fixed = true);",
            "  Real v2(start = 0.0, fixed = true);",
            "  Real iL(start = 0.0, fixed = true);",
            "  Real g_v1;",
            "equation",
            "  g_v1 = Gb * v1 + 0.5 * (Ga - Gb) * (sqrt((v1 + Bp)^2 + eps^2) - sqrt((v1 - Bp)^2 + eps^2));",
            "  C1 * der(v1) = G * (v2 - v1) - g_v1;",
            "  C2 * der(v2) = G * (v1 - v2) + iL;",
            "  L * der(iL) = -v2;",
            "end ChuaSmoothVerified;",
          ].join("\n"),
          isAccepted: true,
          isCompilerVerified: true,
          gateCertificate: {
            passed: true,
            gates: { gate1Syntax: true, gate2Structure: true },
            diagnostics: [],
          },
          upvotes: 29,
          downvotes: 0,
          dpoRole: "chosen",
        },
        {
          id: "ans_seed_chua_rejected",
          bodyMd:
            "Switch to explicit Euler (`euler`) with a large fixed step `dt = 1e-3` so the solver skips over the discontinuities without checking Newton residuals.",
          codePatch: null,
          isAccepted: false,
          isCompilerVerified: false,
          gateCertificate: {
            passed: false,
            gates: { gate1Syntax: false, gate2Structure: false },
            diagnostics: ["Explicit Euler at 1 ms exceeds Chua time constant C1*R ~ 18 us and diverges."],
          },
          upvotes: 0,
          downvotes: 9,
          dpoRole: "rejected",
        },
      ],
      branches: [
        {
          id: "br_seed_chua_verified",
          branchTitle: "Exact event-based Modelica variant using noEvent() vs state events",
          questionDeltaMd: "Can we keep exact piecewise-linear slopes while avoiding zero-crossing chattering?",
          answerMd:
            "Yes: keep `if v1 > Bp ... elseif v1 < -Bp ...` with explicit state events (removing `noEvent`), which lets DASSL/CVODE locate the exact $C^0$ kink instead of stepping across an un-differentiable corner.",
          codePatch: [
            "model ChuaExactEvents",
            "  parameter Real C1 = 10.0e-9, C2 = 100.0e-9, L = 18.0e-3, G = 1/1800.0;",
            "  parameter Real Ga = -0.757576e-3, Gb = -0.409091e-3, Bp = 1.0;",
            "  Real v1(start = 0.15, fixed = true), v2(start = 0.0, fixed = true), iL(start = 0.0, fixed = true);",
            "  Real g_v1;",
            "equation",
            "  g_v1 = if v1 > Bp then Gb*v1 + (Ga - Gb)*Bp elseif v1 < -Bp then Gb*v1 - (Ga - Gb)*Bp else Ga*v1;",
            "  C1 * der(v1) = G * (v2 - v1) - g_v1;",
            "  C2 * der(v2) = G * (v1 - v2) + iL;",
            "  L * der(iL) = -v2;",
            "end ChuaExactEvents;",
          ].join("\n"),
          verificationGate: { passed: true, gates: { gate1Syntax: true, gate2Structure: true }, diagnostics: [] },
          outcome: "verified_solution",
          upvotes: 16,
        },
        {
          id: "br_seed_chua_pitfall",
          branchTitle: "Pitfall: wrapping piecewise-linear abs() inside noEvent() with fixed-step RK4",
          questionDeltaMd: "Does `noEvent(abs(v1 + Bp))` fix the Newton error?",
          answerMd:
            "Using `noEvent()` hides the slope discontinuity from the root finder, which causes Newton Jacobian oscillation in implicit BDF solvers unless `abs()` is smoothed.",
          codePatch: null,
          verificationGate: null,
          outcome: "pitfall_negative",
          upvotes: 12,
        },
      ],
    },
    {
      id: "qa_seed_rankine_superheat",
      wikiSlug: "thermodynamics/rankine-cycle",
      domain: "thermodynamics",
      title: "Enforcing minimum turbine exit vapor quality in a superheated Rankine cycle",
      bodyMd:
        "When optimizing boiler pressure $p_2$ from 6 MPa to 12 MPa in a Rankine cycle, efficiency rises but turbine exit quality $x_4$ drops below $0.88$.\n\nHow do we formulate the reheat/superheat constraint cleanly in Modelica?",
      mreCode: [
        "model RankineQualityCheck",
        "  parameter Real h4 = 2050e3, hf = 191.8e3, hg = 2584.7e3;",
        "  Real x4;",
        "equation",
        "  x4 = (h4 - hf) / (hg - hf);",
        "end RankineQualityCheck;",
      ].join("\n"),
      dialect: "modelica",
      tags: ["modelica", "thermodynamics", "rankine-cycle", "steam-turbine"],
      status: "verified",
      acceptedAnswerId: "ans_seed_rankine_chosen",
      upvotes: 27,
      variantCount: 2,
      split: "sft",
      sourceModels: ["claude-sonnet-4"],
      answers: [
        {
          id: "ans_seed_rankine_chosen",
          bodyMd:
            "Compute vapor quality $x_4 = (h_4 - h_f)/(h_g - h_f)$ using the actual (non-isentropic) turbine exit enthalpy $h_4 = h_3 - \\eta_t (h_3 - h_{4s})$ and guard the wet-steam erosion floor via `assert(x4 >= 0.88, ...)` or increase superheat $T_3$.",
          codePatch: [
            "model RankineSuperheatVerified",
            "  parameter Real etaTurb = 0.88;",
            "  parameter Real h3 = 3520.0e3;",
            "  parameter Real h4s = 2210.0e3;",
            "  parameter Real hf = 191.81e3;",
            "  parameter Real hg = 2584.7e3;",
            "  Real h4;",
            "  Real x4;",
            "equation",
            "  h4 = h3 - etaTurb * (h3 - h4s);",
            "  x4 = (h4 - hf) / (hg - hf);",
            '  assert(x4 >= 0.88, "Turbine exit vapor quality below erosion threshold 0.88");',
            "end RankineSuperheatVerified;",
          ].join("\n"),
          isAccepted: true,
          isCompilerVerified: true,
          gateCertificate: {
            passed: true,
            gates: { gate1Syntax: true, gate2Structure: true },
            diagnostics: [],
          },
          upvotes: 24,
          downvotes: 0,
          dpoRole: "chosen",
        },
        {
          id: "ans_seed_rankine_rejected",
          bodyMd:
            "Clamp `x4 = min(1.0, max(0.88, (h4 - hf)/(hg - hf)))` directly in the equation section so the constraint is always satisfied.",
          codePatch: null,
          isAccepted: false,
          isCompilerVerified: false,
          gateCertificate: {
            passed: false,
            gates: { gate1Syntax: false, gate2Structure: false },
            diagnostics: ["Clamping x4 masks physical wet-steam energy balance violations."],
          },
          upvotes: 0,
          downvotes: 7,
          dpoRole: "rejected",
        },
      ],
      branches: [
        {
          id: "br_seed_rankine_verified",
          branchTitle: "Single-stage reheat Rankine cycle extension",
          questionDeltaMd:
            "How does intermediate-pressure reheat improve $x_4$ without exceeding boiler metallurgical temperature limits?",
          answerMd:
            "Expanding through a high-pressure turbine to $p_{\\text{rh}} \\approx 0.2\\,p_2$ and reheating back to $T_3$ shifts the low-pressure expansion line rightward on the $T$–$s$ diagram, keeping $x_4 > 0.92$ while boosting $\\eta_{\\text{th}}$.",
          codePatch: [
            "model RankineReheatStage",
            "  parameter Real etaHp = 0.88, etaLp = 0.89;",
            "  parameter Real h3 = 3399.5e3, h4s = 2920.0e3;",
            "  parameter Real h5 = 3540.0e3, h6s = 2480.0e3;",
            "  Real h4, h6, wTurbTotal;",
            "equation",
            "  h4 = h3 - etaHp * (h3 - h4s);",
            "  h6 = h5 - etaLp * (h5 - h6s);",
            "  wTurbTotal = (h3 - h4) + (h5 - h6);",
            "end RankineReheatStage;",
          ].join("\n"),
          verificationGate: { passed: true, gates: { gate1Syntax: true, gate2Structure: true }, diagnostics: [] },
          outcome: "verified_solution",
          upvotes: 15,
        },
        {
          id: "br_seed_rankine_pitfall",
          branchTitle: "Pitfall: evaluating x4 using isentropic h4s instead of real h4",
          questionDeltaMd: "Why does my cycle fail the moisture check even when actual exit steam is superheated?",
          answerMd:
            "Turbine irreversibility ($\\eta_t < 1$) increases exit entropy and enthalpy ($h_4 > h_{4s}$). Checking $h_{4s}$ instead of $h_4$ underestimates exit vapor quality.",
          codePatch: null,
          verificationGate: null,
          outcome: "pitfall_negative",
          upvotes: 10,
        },
      ],
    },
  ];

  // ── 3. Public Opt-In AI Interaction Traces (6 traces across 2 issues) ─────
  const traceSpecs: SeedAiTraceSpec[] = [
    // Issue 1 (3 traces): Modelica.Blocks.Continuous.LimPID anti-windup initialization
    {
      traceId: "trace_seed_limpid_01",
      sessionId: "sess_seed_limpid_01",
      dialect: "modelica",
      modelRef: "claude-sonnet-4",
      redactedPrompt:
        "Getting M5001 singular initialization on Modelica.Blocks.Continuous.LimPID when Ni = 0 and initType = Init.SteadyState with actuator saturation yMax = 1.0.",
      responseText:
        "Set `Ni = 0.9` (non-zero tracking factor so Tt = Ni*Ti) and use `Init.InitialOutput` when the initial setpoint saturates `yMax`.\n```modelica\nmodel LimPidFixed\n  Modelica.Blocks.Continuous.LimPID pid(k=2.0, Ti=0.5, Ni=0.9, yMax=1.0, yMin=-1.0);\n  Real y(start=0.0, fixed=true);\nequation\n  der(y) = -y + pid.y;\nend LimPidFixed;\n```",
      editOutcome: "accepted",
      userFixedCode: "Modelica.Blocks.Continuous.LimPID pid(k=2.0, Ti=0.5, Ni=0.9, yMax=1.0, yMin=-1.0);",
      userRating: "up",
      failureTags: ["M5001", "singular-jacobian", "anti-windup"],
      gateInitial: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: false,
        gate4DaeBalance: false,
        diagnostics: [
          "[M5001] Division by zero in LimPID tracking gain 1/(Ni*Ti) for 'Modelica.Blocks.Continuous.LimPID'",
        ],
      },
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: true,
        diagnostics: [],
      },
    },
    {
      traceId: "trace_seed_limpid_02",
      sessionId: "sess_seed_limpid_02",
      dialect: "modelica",
      modelRef: "gpt-4o",
      redactedPrompt:
        "Error M5001 in Modelica.Blocks.Continuous.LimPID initialization: anti-windup back-calculation Ni = 0 causes singular Jacobian during Init.SteadyState.",
      responseText:
        "Avoid `Ni = 0` in `Modelica.Blocks.Continuous.LimPID` and keep `Ni > 0` (e.g., `Ni = 0.9`) for bounded anti-windup tracking.",
      editOutcome: "manual_fixed",
      userFixedCode:
        "Modelica.Blocks.Continuous.LimPID controller(k=2.5, Ti=0.8, Ni=0.9, yMax=1.0, yMin=-1.0, initType=Modelica.Blocks.Types.Init.InitialOutput);",
      userRating: "up",
      failureTags: ["M5001", "anti-windup", "initialization"],
      gateInitial: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: false,
        gate4DaeBalance: false,
        diagnostics: ["[M5001] Singular steady-state system in 'Modelica.Blocks.Continuous.LimPID'"],
      },
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: true,
        diagnostics: [],
      },
    },
    {
      traceId: "trace_seed_limpid_03",
      sessionId: "sess_seed_limpid_03",
      dialect: "modelica",
      modelRef: "claude-sonnet-4",
      redactedPrompt:
        "Why does Modelica.Blocks.Continuous.LimPID report M5001 singular steady-state initialization when yMax = 1.0 saturates and Ni = 0?",
      responseText: "Try adding an extra `initial equation der(y) = 0;` while keeping `Ni = 0`.",
      editOutcome: "reverted",
      userFixedCode: null,
      userRating: "down",
      failureTags: ["M5001", "anti-windup"],
      gateInitial: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: false,
        gate4DaeBalance: false,
        diagnostics: ["[M5001] Overdetermined initial equations on 'Modelica.Blocks.Continuous.LimPID'"],
      },
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: false,
        gate4DaeBalance: false,
        diagnostics: ["[M5001] Overdetermined initial equations on 'Modelica.Blocks.Continuous.LimPID'"],
      },
    },

    // Issue 2 (3 traces): ChuaCircuit stiff solver Newton convergence failure
    {
      traceId: "trace_seed_chua_01",
      sessionId: "sess_seed_chua_01",
      dialect: "modelica",
      modelRef: "claude-sonnet-4",
      redactedPrompt:
        "Newton iteration convergence failure in Modelica.Electrical.Analog.Examples.ChuaCircuit at piecewise-linear abs(v1 + Bp) breakpoint with stiff DASSL solver.",
      responseText:
        "Replace sharp `abs(v1 +/- Bp)` with smooth `sqrt((v1 +/- Bp)^2 + eps^2)` or explicit state-event `if/elseif` branches so DASSL/CVODE Newton steps converge cleanly.\n```modelica\nmodel ChuaSmooth\n  parameter Real eps = 1e-4, Bp = 1.0, Ga = -0.757576e-3, Gb = -0.409091e-3;\n  Real v1(start=0.15, fixed=true);\n  Real g_v1;\nequation\n  g_v1 = Gb*v1 + 0.5*(Ga-Gb)*(sqrt((v1+Bp)^2+eps^2) - sqrt((v1-Bp)^2+eps^2));\nend ChuaSmooth;\n```",
      editOutcome: "accepted",
      userFixedCode: "g_v1 = Gb * v1 + 0.5 * (Ga - Gb) * (sqrt((v1 + Bp)^2 + 1e-8) - sqrt((v1 - Bp)^2 + 1e-8));",
      userRating: "up",
      failureTags: ["convergence-failure", "stiff-solver", "chua-circuit"],
      gateInitial: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: false,
        diagnostics: ["Newton iteration convergence failure in 'Modelica.Electrical.Analog.Examples.ChuaCircuit'"],
      },
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: true,
        diagnostics: [],
      },
    },
    {
      traceId: "trace_seed_chua_02",
      sessionId: "sess_seed_chua_02",
      dialect: "modelica",
      modelRef: "deepseek-r1",
      redactedPrompt:
        "Modelica.Electrical.Analog.Examples.ChuaCircuit failed to converge during stiff CVODE integration when v1 crosses Chua diode breakpoint Bp.",
      responseText:
        "Smooth the piecewise-linear diode characteristic with `eps = 1e-4` and tighten solver tolerance to `1e-6` to prevent step-size collapse.",
      editOutcome: "manual_fixed",
      userFixedCode: "g_v1 = if v1 > Bp then Gb*v1 + (Ga-Gb)*Bp elseif v1 < -Bp then Gb*v1 - (Ga-Gb)*Bp else Ga*v1;",
      userRating: "up",
      failureTags: ["convergence-failure", "stiff-solver"],
      gateInitial: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: false,
        diagnostics: ["Failed to converge at breakpoint Bp in 'Modelica.Electrical.Analog.Examples.ChuaCircuit'"],
      },
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: true,
        diagnostics: [],
      },
    },
    {
      traceId: "trace_seed_chua_03",
      sessionId: "sess_seed_chua_03",
      dialect: "modelica",
      modelRef: "gpt-4o",
      redactedPrompt:
        "Stiff solver convergence failure in Modelica.Electrical.Analog.Examples.ChuaCircuit: step size too small near piecewise-linear abs() discontinuity.",
      responseText: "Wrap `abs(v1 + Bp)` inside `noEvent(...)` and switch to explicit Euler with dt = 1e-3.",
      editOutcome: "reverted",
      userFixedCode: null,
      userRating: "down",
      failureTags: ["convergence-failure", "stiff-solver"],
      gateInitial: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: false,
        diagnostics: ["Newton iteration convergence failure in 'Modelica.Electrical.Analog.Examples.ChuaCircuit'"],
      },
      gateFinal: {
        gate1GlrSyntax: true,
        gate2QudvUnits: true,
        gate3SmtFeasibility: true,
        gate4DaeBalance: false,
        diagnostics: ["Newton iteration convergence failure in 'Modelica.Electrical.Analog.Examples.ChuaCircuit'"],
      },
    },
  ];

  const insertThreadStmt = database.db.prepare(
    `INSERT OR IGNORE INTO qa_threads (
       id, wiki_slug, domain, space_id, title, body_md, mre_code, dialect,
       tags_json, status, accepted_answer_id, author_id, upvotes, variant_count,
       split, source_models_json
     ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const insertAnswerStmt = database.db.prepare(
    `INSERT OR IGNORE INTO qa_answers (
       id, thread_id, branch_id, body_md, code_patch, author_id,
       is_accepted, is_compiler_verified, gate_certificate_json,
       upvotes, downvotes, dpo_role
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const insertBranchStmt = database.db.prepare(
    `INSERT OR IGNORE INTO qa_branches (
       id, thread_id, parent_branch_id, branch_title, question_delta_md,
       answer_md, code_patch, verification_gate_json, outcome, author_id, upvotes
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const insertTraceStmt = database.db.prepare(
    `INSERT OR IGNORE INTO ai_interaction_traces (
       trace_id, session_id, user_id, org_id, tenant_scope, dialect,
       compute_dial, model_ref, prompt_hash, redacted_prompt, response_text,
       gate1_to_4_initial_json, gate1_to_4_final_json,
       edit_outcome, user_fixed_code, user_rating, failure_tags_json,
       allow_training_opt_in
     ) VALUES (?, ?, ?, NULL, 'public', ?, 'auto-escalate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );

  let qaThreads = 0;
  let traces = 0;

  database.db.transaction(() => {
    for (const qa of qaSpecs) {
      const threadRes = insertThreadStmt.run(
        qa.id,
        qa.wikiSlug,
        qa.domain,
        qa.title,
        qa.bodyMd,
        qa.mreCode,
        qa.dialect,
        JSON.stringify(qa.tags),
        qa.status,
        qa.acceptedAnswerId,
        authorId,
        qa.upvotes,
        qa.variantCount,
        qa.split,
        JSON.stringify(qa.sourceModels),
      );
      if (threadRes.changes > 0) {
        qaThreads += 1;
      }

      for (const ans of qa.answers) {
        insertAnswerStmt.run(
          ans.id,
          qa.id,
          ans.branchId ?? null,
          ans.bodyMd,
          ans.codePatch,
          authorId,
          ans.isAccepted ? 1 : 0,
          ans.isCompilerVerified ? 1 : 0,
          ans.gateCertificate ? JSON.stringify(ans.gateCertificate) : null,
          ans.upvotes,
          ans.downvotes,
          ans.dpoRole,
        );
      }

      for (const br of qa.branches) {
        insertBranchStmt.run(
          br.id,
          qa.id,
          br.parentBranchId ?? null,
          br.branchTitle,
          br.questionDeltaMd,
          br.answerMd,
          br.codePatch,
          br.verificationGate ? JSON.stringify(br.verificationGate) : null,
          br.outcome,
          authorId,
          br.upvotes,
        );
      }
    }

    for (const tr of traceSpecs) {
      const traceRes = insertTraceStmt.run(
        tr.traceId,
        tr.sessionId,
        authorId,
        tr.dialect,
        tr.modelRef,
        sha256Hex(tr.redactedPrompt),
        tr.redactedPrompt,
        tr.responseText,
        JSON.stringify(tr.gateInitial),
        JSON.stringify(tr.gateFinal),
        tr.editOutcome,
        tr.userFixedCode,
        tr.userRating,
        JSON.stringify(tr.failureTags),
      );
      if (traceRes.changes > 0) {
        traces += 1;
      }
    }
  })();

  return { articles, qaThreads, traces };
}
