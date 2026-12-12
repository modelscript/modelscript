// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EngineeringDomainId } from "@modelscript/rotunda/componentGalleryCatalog";

export interface OpenModelGalleryItem {
  id: string;
  title: string;
  /** Optional canonical library FQN (resolved via getClassSource / getDiagramPreviewSvgs when mounted). */
  fqn?: string | undefined;
  dialect: string;
  dialectLabel: string;
  category: Exclude<EngineeringDomainId, "all">;
  packageName: string;
  packageVersion: string;
  /** True if package is mounted by default (e.g. Modelica Standard Library / SysML stdlib) rather than an optional Editor add-on. */
  bundledByDefault?: boolean | undefined;
  summary: string;
  nodeCount: number;
  edgeCount: number;
  keywords: string[];
  /** Multi-node connected schematic diagram SVG (`viewBox="0 0 280 156"`), upgraded live via `getDiagramPreviewSvgs`. */
  diagramSvg: string;
  /** Self-contained runnable source fallback so opening works instantaneously even before remote archive streaming finishes. */
  fallbackCode: string;
  suggestedFilename: string;
  /** Optional multi-file workspace bundle loaded alongside `suggestedFilename`. */
  files?: Record<string, string> | undefined;
}

const DIAG_ATTRS =
  'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 156" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" fill="none"';

export const CURATED_OPEN_MODELS: OpenModelGalleryItem[] = [
  // ── ELECTRICAL ──────────────────────────────────────────────────────
  {
    id: "chua-circuit",
    title: "Chua's Chaotic Circuit",
    fqn: "Modelica.Electrical.Analog.Examples.ChuaCircuit",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "electrical",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "Canonical autonomous chaotic oscillator combining linear LC resonator stages with a piecewise-linear negative-resistance Chua diode.",
    nodeCount: 6,
    edgeCount: 8,
    keywords: ["chua", "chaos", "attractor", "oscillator", "nonlinear", "rlc", "analog", "circuit"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <path d="M36 34 H234 M36 118 H234" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="36" y1="34" x2="36" y2="54" stroke="#2563eb" stroke-width="1.8"/>
      <path d="M36 54 A7 6 0 0 1 36 66 A7 6 0 0 1 36 78 A7 6 0 0 1 36 90 A7 6 0 0 1 36 102" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="36" y1="102" x2="36" y2="118" stroke="#2563eb" stroke-width="1.8"/>
      <text x="14" y="81" font-size="9.5" font-weight="600" fill="#475569" font-family="Inter,sans-serif">L</text>
      <rect x="74" y="26" width="38" height="16" rx="2" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.8"/>
      <text x="86" y="37" font-size="9" font-weight="700" fill="#1e3a8a" font-family="Inter,sans-serif">G</text>
      <line x1="60" y1="34" x2="60" y2="70" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="49" y1="70" x2="71" y2="70" stroke="#1d4ed8" stroke-width="2.3"/>
      <line x1="49" y1="78" x2="71" y2="78" stroke="#1d4ed8" stroke-width="2.3"/>
      <line x1="60" y1="78" x2="60" y2="118" stroke="#2563eb" stroke-width="1.8"/>
      <text x="66" y="94" font-size="9" font-weight="600" fill="#475569" font-family="Inter,sans-serif">C2</text>
      <line x1="154" y1="34" x2="154" y2="70" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="143" y1="70" x2="165" y2="70" stroke="#1d4ed8" stroke-width="2.3"/>
      <line x1="143" y1="78" x2="165" y2="78" stroke="#1d4ed8" stroke-width="2.3"/>
      <line x1="154" y1="78" x2="154" y2="118" stroke="#2563eb" stroke-width="1.8"/>
      <text x="160" y="94" font-size="9" font-weight="600" fill="#475569" font-family="Inter,sans-serif">C1</text>
      <rect x="216" y="54" width="36" height="44" rx="4" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.9"/>
      <path d="M222 86 L229 80 L239 72 L246 66" stroke="#dc2626" stroke-width="2" stroke-linecap="round"/>
      <text x="226" y="48" font-size="9" font-weight="700" fill="#1e3a8a" font-family="Inter,sans-serif">Nr</text>
      <line x1="234" y1="34" x2="234" y2="54" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="234" y1="98" x2="234" y2="118" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="135" y1="118" x2="135" y2="132" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="123" y1="132" x2="147" y2="132" stroke="#1e293b" stroke-width="2"/>
      <line x1="127" y1="137" x2="143" y2="137" stroke="#1e293b" stroke-width="1.7"/>
      <line x1="131" y1="142" x2="139" y2="142" stroke="#1e293b" stroke-width="1.5"/>
      <circle cx="60" cy="34" r="2.8" fill="#2563eb"/><circle cx="154" cy="34" r="2.8" fill="#2563eb"/>
      <circle cx="60" cy="118" r="2.8" fill="#2563eb"/><circle cx="154" cy="118" r="2.8" fill="#2563eb"/><circle cx="135" cy="118" r="2.8" fill="#2563eb"/>
    </svg>`,
    suggestedFilename: "ChuaCircuit.mo",
    fallbackCode: `model ChuaCircuit "Chua's chaotic autonomous RLC circuit"
  Modelica.Electrical.Analog.Basic.Inductor L(L = 18) annotation(Placement(transformation(extent={{-80,-12},{-60,8}})));
  Modelica.Electrical.Analog.Basic.Resistor Ro(R = 12.5e-3) annotation(Placement(transformation(extent={{-80,-44},{-60,-24}})));
  Modelica.Electrical.Analog.Basic.Conductor G(G = 0.565) annotation(Placement(transformation(extent={{-28,24},{-8,44}})));
  Modelica.Electrical.Analog.Basic.Capacitor C1(C = 10, v(start = 4, fixed = true)) annotation(Placement(transformation(extent={{18,-12},{38,8}})));
  Modelica.Electrical.Analog.Basic.Capacitor C2(C = 100) annotation(Placement(transformation(extent={{-46,-12},{-26,8}})));
  Modelica.Electrical.Analog.Examples.Utilities.NonlinearResistor Nr(
    Ga = -0.757576,
    Gb = -0.409091,
    Ve = 1
  ) annotation(Placement(transformation(extent={{58,-12},{78,8}})));
  Modelica.Electrical.Analog.Basic.Ground Gnd annotation(Placement(transformation(extent={{-12,-66},{8,-46}})));
equation
  connect(L.p, G.p) annotation(Line(points={{-70,8},{-70,34},{-28,34}}, color={0,0,255}));
  connect(C2.p, G.p) annotation(Line(points={{-36,8},{-36,34},{-28,34}}, color={0,0,255}));
  connect(G.n, C1.p) annotation(Line(points={{-8,34},{28,34},{28,8}}, color={0,0,255}));
  connect(Nr.p, C1.p) annotation(Line(points={{68,8},{68,34},{28,34}}, color={0,0,255}));
  connect(L.n, Ro.p) annotation(Line(points={{-70,-12},{-70,-24}}, color={0,0,255}));
  connect(Ro.n, Gnd.p) annotation(Line(points={{-70,-44},{-70,-46},{-2,-46}}, color={0,0,255}));
  connect(C2.n, Gnd.p) annotation(Line(points={{-36,-12},{-36,-46},{-2,-46}}, color={0,0,255}));
  connect(C1.n, Gnd.p) annotation(Line(points={{28,-12},{28,-46},{-2,-46}}, color={0,0,255}));
  connect(Nr.n, Gnd.p) annotation(Line(points={{68,-12},{68,-46},{-2,-46}}, color={0,0,255}));
  annotation(experiment(StopTime = 500, Interval = 0.5));
end ChuaCircuit;
`,
  },
  {
    id: "syria-national-grid-reconstruction",
    title: "Syria 400/230 kV National Grid + Palmyra 460 MVA Solar/BESS Study",
    dialect: "psse",
    dialectLabel: "PSS/E + PSCAD + SysML2 + Modelica + Fortran",
    category: "electrical",
    packageName: "PowerGrid-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "Multi-language 50 Hz transmission & IBR interconnection study pairing PSS/E power flow/dynamics, PSCAD EMT, Fortran 90 VSG control, Modelica twin, SysML v2 contracts, COMTRADE oscillography, and live report.",
    nodeCount: 28,
    edgeCount: 39,
    keywords: ["syria", "palmyra", "psse", "pscad", "ibr", "grid", "solar", "bess", "fortran", "sysml2", "openipsl"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="16" y="22" width="58" height="32" rx="5" fill="#fef3c7" stroke="#d97706" stroke-width="1.8"/>
      <text x="45" y="42" text-anchor="middle" font-size="8.5" font-weight="700" fill="#92400e" font-family="Inter,sans-serif">PV 360</text>
      <rect x="16" y="98" width="58" height="32" rx="5" fill="#dbeafe" stroke="#2563eb" stroke-width="1.8"/>
      <text x="45" y="118" text-anchor="middle" font-size="8.5" font-weight="700" fill="#1e3a8a" font-family="Inter,sans-serif">GFM 100</text>
      <line x1="74" y1="38" x2="108" y2="78" stroke="#0284c7" stroke-width="2"/>
      <line x1="74" y1="114" x2="108" y2="78" stroke="#0284c7" stroke-width="2"/>
      <line x1="108" y1="24" x2="108" y2="132" stroke="#0f766e" stroke-width="3.5"/>
      <text x="108" y="16" text-anchor="middle" font-size="8" font-weight="700" fill="#0f766e" font-family="Inter,sans-serif">Palmyra 400kV</text>
      <line x1="108" y1="42" x2="196" y2="42" stroke="#0f766e" stroke-width="2"/>
      <line x1="108" y1="78" x2="196" y2="78" stroke="#0f766e" stroke-width="2"/>
      <line x1="108" y1="114" x2="196" y2="114" stroke="#0f766e" stroke-width="2"/>
      <circle cx="212" cy="42" r="14" fill="#ecfdf5" stroke="#059669" stroke-width="1.8"/>
      <text x="212" y="45" text-anchor="middle" font-size="7.5" font-weight="700" fill="#065f46" font-family="Inter,sans-serif">Homs</text>
      <circle cx="212" cy="78" r="14" fill="#ecfdf5" stroke="#059669" stroke-width="1.8"/>
      <text x="212" y="81" text-anchor="middle" font-size="7.5" font-weight="700" fill="#065f46" font-family="Inter,sans-serif">Adraa</text>
      <circle cx="212" cy="114" r="14" fill="#fef2f2" stroke="#dc2626" stroke-width="1.8"/>
      <text x="212" y="117" text-anchor="middle" font-size="7.5" font-weight="700" fill="#991b1b" font-family="Inter,sans-serif">DEZ</text>
      <text x="140" y="148" text-anchor="middle" font-size="8" font-weight="600" fill="#475569" font-family="Inter,sans-serif">5-Language Grid Reconstruction Thread</text>
    </svg>`,
    suggestedFilename: "SyriaGrid400kV.raw",
    fallbackCode: `0, 100.0, 35, 0, 1, 50.0 / Syrian 400/230 kV National Grid (Synthetic)
SYRIA 400 KV BACKBONE & PALMYRA 460 MVA SOLAR+BESS POI
SYNTHETIC RECONSTRUCTION WORKSPACE
101, 'DEIR_ALI_400', 400.000, 3, 1, 1, 1, 1.025, 0.0, 1.05, 0.95, 1.10, 0.90
103, 'ADRAA_400   ', 400.000, 2, 1, 1, 1, 1.025, 0.0, 1.05, 0.95, 1.10, 0.90
105, 'HOMS_400    ', 400.000, 1, 1, 1, 1, 1.010, 0.0, 1.05, 0.95, 1.10, 0.90
109, 'PALMYRA_400 ', 400.000, 1, 1, 1, 1, 1.015, 0.0, 1.05, 0.95, 1.10, 0.90
110, 'DEIRZOR_400 ', 400.000, 1, 1, 1, 1, 0.990, 0.0, 1.05, 0.95, 1.10, 0.90
0 / END OF BUS DATA, BEGIN LOAD DATA
103, '1 ', 1, 1, 1, 180.0, 50.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
105, '1 ', 1, 1, 1, 320.0, 90.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
109, '1 ', 1, 1, 1, 65.0, 22.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
110, '1 ', 1, 1, 1, 160.0, 45.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
101, '1 ', 520.0, 0.0, 400.0, -250.0, 1.025, 0, 0, 800.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 750.0, 100.0, 1, 1.0
103, '1 ', 200.0, 0.0, 280.0, -180.0, 1.025, 0, 0, 600.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 550.0, 80.0, 1, 1.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
101, 103, '1 ', 0.00165, 0.00847, 0.25117, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 41.3, 1, 1.0
105, 103, '1 ', 0.00514, 0.02637, 0.78197, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 128.6, 1, 1.0
105, 109, '1 ', 0.00578, 0.02962, 0.87835, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.5, 1, 1.0
105, 109, '2 ', 0.00578, 0.02962, 0.87835, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.5, 1, 1.0
109, 103, '1 ', 0.00660, 0.03380, 1.00200, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 165.0, 1, 1.0
110, 109, '1 ', 0.00765, 0.03919, 1.16221, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 191.2, 1, 1.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA
Q`,
    files: {
      "SyriaGrid400kV.raw": `0, 100.0, 35, 0, 1, 50.0 / Syrian 400/230 kV National Grid (Synthetic)
SYRIA 400 KV BACKBONE & PALMYRA 460 MVA SOLAR+BESS POI
SYNTHETIC RECONSTRUCTION WORKSPACE
101, 'DEIR_ALI_400', 400.000, 3, 1, 1, 1, 1.025, 0.0, 1.05, 0.95, 1.10, 0.90
103, 'ADRAA_400   ', 400.000, 2, 1, 1, 1, 1.025, 0.0, 1.05, 0.95, 1.10, 0.90
105, 'HOMS_400    ', 400.000, 1, 1, 1, 1, 1.010, 0.0, 1.05, 0.95, 1.10, 0.90
109, 'PALMYRA_400 ', 400.000, 1, 1, 1, 1, 1.015, 0.0, 1.05, 0.95, 1.10, 0.90
110, 'DEIRZOR_400 ', 400.000, 1, 1, 1, 1, 0.990, 0.0, 1.05, 0.95, 1.10, 0.90
0 / END OF BUS DATA, BEGIN LOAD DATA
103, '1 ', 1, 1, 1, 180.0, 50.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
105, '1 ', 1, 1, 1, 320.0, 90.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
109, '1 ', 1, 1, 1, 65.0, 22.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
110, '1 ', 1, 1, 1, 160.0, 45.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
101, '1 ', 520.0, 0.0, 400.0, -250.0, 1.025, 0, 0, 800.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 750.0, 100.0, 1, 1.0
103, '1 ', 200.0, 0.0, 280.0, -180.0, 1.025, 0, 0, 600.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 550.0, 80.0, 1, 1.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
101, 103, '1 ', 0.00165, 0.00847, 0.25117, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 41.3, 1, 1.0
105, 103, '1 ', 0.00514, 0.02637, 0.78197, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 128.6, 1, 1.0
105, 109, '1 ', 0.00578, 0.02962, 0.87835, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.5, 1, 1.0
105, 109, '2 ', 0.00578, 0.02962, 0.87835, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 144.5, 1, 1.0
109, 103, '1 ', 0.00660, 0.03380, 1.00200, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 165.0, 1, 1.0
110, 109, '1 ', 0.00765, 0.03919, 1.16221, 900.0, 990.0, 1080.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 191.2, 1, 1.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA
Q`,
      "SyriaGrid400kV.dyr": `// @thread: 101.H <-> SysML2::SyriaReconstructionStudy::SyriaBackboneGrid.deirAliInertiaSec
101 'GENROU' 1  6.80 0.035 0.60 0.055 5.20 2.0 1.85 1.75 0.25 0.45 0.18 0.12 0.10 0.35 /
101 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
101 'TGOV1'  1  0.05 0.50 1.05 0.10 1.0 3.0 0.0 /
103 'GENROU' 1  6.20 0.035 0.55 0.050 4.80 2.0 1.80 1.70 0.26 0.46 0.19 0.13 0.10 0.32 /
103 'ESST4B' 1  0.02 10.0 10.0 4.5 -3.5 0.02 1.0 0.0 4.5 -3.5 0.0 5.0 0.0 8.0 0.10 0.0 0.0 /
103 'TGOV1'  1  0.05 0.48 1.05 0.10 1.0 2.8 0.0 /`,
      "palmyra_gfm_vsg.f90": `! @thread: h_vsg <-> SysML2::SyriaReconstructionStudy::PalmyraSolarBessPlant.vsgInertiaSec
subroutine palmyra_gfm_vsg_step(v_poi_pu, p_meas_pu, q_meas_pu, p_ref_pu, q_ref_pu, delt, timezero, df_state, f_cmd_hz, v_cmd_pu)
  implicit none
  real(8), intent(in)    :: v_poi_pu, p_meas_pu, q_meas_pu, p_ref_pu, q_ref_pu, delt
  integer, intent(in)    :: timezero
  real(8), intent(inout) :: df_state
  real(8), intent(out)   :: f_cmd_hz, v_cmd_pu
  real(8) :: h_vsg, d_vsg, f_nom, v_ref, v_tov_limit, k_q, df_prev, dv_dt, df_next
  h_vsg = 4.0d0
  d_vsg = 12.0d0
  f_nom = 50.0d0
  v_ref = 1.015d0
  v_tov_limit = 1.20d0
  k_q = 0.06d0
  df_prev = df_state
  if (timezero /= 0) then
    df_prev = 0.0d0
  end if
  dv_dt = ((p_ref_pu - p_meas_pu) - d_vsg * df_prev) / (2.0d0 * h_vsg)
  df_next = df_prev + dv_dt * delt
  df_state = df_next
  f_cmd_hz = f_nom * (1.0d0 + df_next)
  v_cmd_pu = v_ref - k_q * (q_meas_pu - q_ref_pu)
  if (v_poi_pu > v_tov_limit) then
    v_cmd_pu = v_cmd_pu - 0.5d0 * (v_poi_pu - v_tov_limit)
  end if
end subroutine palmyra_gfm_vsg_step`,
      "SyriaPalmyraPlant.mo": `model SyriaPalmyraPlant "Palmyra 460 MVA Hybrid Solar PV + GFM BESS Twin"
  // @thread: H_vsg <-> SysML2::SyriaReconstructionStudy::PalmyraSolarBessPlant.vsgInertiaSec
  parameter Real H_vsg = 4.0 "GFM BESS virtual inertia constant [s]";
  parameter Real D_vsg = 12.0 "GFM BESS damping coefficient [pu]";
  parameter Real S_pv_mva = 360.0 "Solar PV GFL plant rating [MVA]";
  parameter Real S_bess_mva = 100.0 "GFM BESS stabilizer rating [MVA]";
  parameter Real f_nom = 50.0 "Nominal frequency [Hz]";
  parameter Real V_ref = 1.015 "POI voltage setpoint [pu]";
  parameter Real X_grid = 0.0338 "Equivalent corridor reactance [pu]";
  parameter Real Kp_lvrt = 1.8 "LVRT reactive gain [pu/pu]";
  parameter Real P_ref = 0.78 "Pre-fault active power export setpoint [pu]";
  Real delta(start = 0.39405), omega(start = 1.0), v_poi(start = 1.015), freq_hz, q_bess, p_export, fault_dip;
equation
  fault_dip = if time >= 0.12 and time <= 0.24 then 0.22 else 0.0;
  p_export = ((S_pv_mva + S_bess_mva) / 500.0) * sin(delta) / (X_grid * 6.0 + 0.25) * (1.0 - 0.6 * fault_dip);
  q_bess = Kp_lvrt * (V_ref - v_poi);
  2.0 * H_vsg * der(omega) = P_ref - p_export - D_vsg * (omega - 1.0);
  der(delta) = 2.0 * 3.141592653589793 * f_nom * (omega - 1.0);
  0.03 * der(v_poi) = (V_ref - fault_dip + 0.08 * q_bess) - v_poi;
  freq_hz = f_nom * omega;
  annotation(experiment(StopTime = 1.0, Interval = 0.005));
end SyriaPalmyraPlant;`,
      "SyriaReconstructionStudy.sysml": `package SyriaReconstructionStudy {
  private import ScalarValues::*;
  part def PalmyraSolarBessPlant {
    attribute nominalFreqHz : Real = 50.0;
    attribute solarPvMva : Real = 360.0;
    attribute gfmBessMva : Real = 100.0;
    attribute totalIbrMva : Real = 460.0;
    attribute poiVoltageKv : Real = 400.0;
    attribute movVrefKv : Real = 460.0;
    attribute minScrRatio : Real = 2.0;
    attribute maxThdPercent : Real = 1.5;
    attribute maxPostFaultVpu : Real = 1.20;
    attribute vsgInertiaSec : Real = 4.0;
  }
  part def SyriaBackboneGrid {
    attribute nominalFreqHz : Real = 50.0;
    attribute vMinLimitPu : Real = 0.90;
    attribute vMaxLimitPu : Real = 1.10;
    attribute deirAliInertiaSec : Real = 5.2;
    attribute genrouDampingPu : Real = 2.0;
  }
  requirement def VoltageBoundsReq {
    doc /* National 400/230 kV backbone steady-state bus voltages shall remain within 0.90 to 1.10 pu. */
    subject grid : SyriaBackboneGrid;
    require constraint { minVmPu >= grid.vMinLimitPu }
    require constraint { maxVmPu <= grid.vMaxLimitPu }
  }
  requirement def WeakGridScrReq {
    doc /* Palmyra 400 kV POI shall maintain SCR >= 1.5 with 100 MVA GFM BESS virtual inertia support. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.minScrRatio >= 1.5 }
    require constraint { plant.gfmBessMva >= 80.0 }
  }
  requirement def SurgeProtectionBilReq {
    doc /* 400 kV MOV surge arresters shall be rated >= 460 kV for fault-clearing TOV coordination. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.movVrefKv >= 460.0 }
  }
  requirement def HarmonicQualityReq {
    doc /* IEEE 519 THD at 400 kV POI shall stay <= 1.5%. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.maxThdPercent <= 1.5 }
  }
  requirement def FaultRideThroughReq {
    doc /* IEEE 2800 Clause 5.4.2 post-fault transient overvoltage <= 1.20 pu. */
    subject plant : PalmyraSolarBessPlant;
    require constraint { plant.maxPostFaultVpu <= 1.20 }
  }
  satisfy VoltageBoundsReq by SyriaBackboneGrid;
  satisfy WeakGridScrReq by PalmyraSolarBessPlant;
  satisfy SurgeProtectionBilReq by PalmyraSolarBessPlant;
  satisfy HarmonicQualityReq by PalmyraSolarBessPlant;
  satisfy FaultRideThroughReq by PalmyraSolarBessPlant;

  part def SummerOperatingScenario :> SyriaBackboneGrid {
    attribute season = "SummerPeak";
    attribute rawFile = "SyriaGrid400kV.raw";
    attribute dyrFile = "SyriaGrid400kV.dyr";
    attribute loadScale = 1.15;
    attribute ambientTempC = 45;
    attribute windSpeedMs = 0.61;
  }
  part def WinterOperatingScenario :> SyriaBackboneGrid {
    attribute season = "WinterPeak";
    attribute rawFile = "SyriaGrid400kV.raw";
    attribute dyrFile = "SyriaGrid400kV.dyr";
    attribute loadScale = 0.85;
    attribute ambientTempC = 5;
    attribute windSpeedMs = 1.8;
  }
  variation part def SeasonalOperatingScenarios {
    variant part summerPeak : SummerOperatingScenario;
    variant part winterPeak : WinterOperatingScenario;
  }
  requirement def SummerBadiaThermalAndVoltageReq {
    doc /* Summer peak (45 C desert ambient): converged powerflow, V_min >= 0.90 pu, IEEE 738 DLR >= 0.70. */
    subject scenario : SummerOperatingScenario;
    assume constraint { season == "SummerPeak" }
    require constraint { minVmPu >= 0.90 and convergedPowerFlow == true and dlrRatingFactor >= 0.70 }
  }
  requirement def WinterBackboneThermalAndVoltageReq {
    doc /* Winter peak (5 C ambient): converged powerflow, V_min >= 0.94 pu, IEEE 738 DLR >= 1.15. */
    subject scenario : WinterOperatingScenario;
    assume constraint { season == "WinterPeak" }
    require constraint { minVmPu >= 0.94 and convergedPowerFlow == true and dlrRatingFactor >= 1.15 }
  }
  satisfy SummerBadiaThermalAndVoltageReq by SummerOperatingScenario;
  satisfy WinterBackboneThermalAndVoltageReq by WinterOperatingScenario;
}`,
      "ReconstructionReport.md": `# Syrian National Grid Reconstruction — IBR Interconnection Study Report

**System:** Palmyra / Syrian Badia Hybrid Solar PV + Grid-Forming BESS (**{{ SyriaReconstructionStudy.PalmyraSolarBessPlant.totalIbrMva }} MVA** @ **{{ SyriaReconstructionStudy.PalmyraSolarBessPlant.nominalFreqHz }} Hz**)

| Metric | Live Result |
| :--- | :--- |
| PSS/E Power Flow | **{{ psse.converged }}** ({{ psse.iterations }} iterations) |
| Voltage Envelope | {{ psse.vMinPu }} pu ({{ psse.vMinBus }}) / {{ psse.vMaxPu }} pu |
| POI Short-Circuit / SCR | {{ psse.poiIscKa }} kA · **SCR = {{ psse.poiScr }}** |
| N-1 Screening | **{{ psse.n1Status }}** ({{ psse.n1Violations }} violations / {{ psse.n1Total }}) |
| Fortran VSG Inertia / Damping | {{ fortran.h_vsg }} s / {{ fortran.d_vsg }} pu |

::diagram{model="SyriaGrid400kV.raw"}

::requirements{target="SyriaReconstructionStudy"}
`,
    },
  },

  // ── VR 3D SHOWCASE (BUNDLED & INSTANTLY LAUNCHABLE) ─────────────────
  {
    id: "vr-hexacopter-drone",
    title: "Autonomous Hexacopter UAV (VR 3D)",
    dialect: "urdf",
    dialectLabel: "URDF",
    category: "robotics-cad",
    packageName: "VR-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "6-rotor autonomous carbon-fiber hexacopter UAV with central avionics hub, 6 radial arms, 6 continuous brushless rotor joints, 2-axis camera gimbal, and underslung 6S LiPo battery pack.",
    nodeCount: 16,
    edgeCount: 15,
    keywords: ["vr", "rotunda", "3d", "urdf", "drone", "uav", "hexacopter", "rotor", "gimbal", "robotics", "multibody"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <line x1="140" y1="78" x2="214" y2="78" stroke="#334155" stroke-width="3.2" stroke-linecap="round"/>
      <line x1="140" y1="78" x2="177" y2="38" stroke="#334155" stroke-width="3.2" stroke-linecap="round"/>
      <line x1="140" y1="78" x2="103" y2="38" stroke="#334155" stroke-width="3.2" stroke-linecap="round"/>
      <line x1="140" y1="78" x2="66" y2="78" stroke="#334155" stroke-width="3.2" stroke-linecap="round"/>
      <line x1="140" y1="78" x2="103" y2="118" stroke="#334155" stroke-width="3.2" stroke-linecap="round"/>
      <line x1="140" y1="78" x2="177" y2="118" stroke="#334155" stroke-width="3.2" stroke-linecap="round"/>
      <ellipse cx="214" cy="78" rx="24" ry="13" fill="#e0f2fe" stroke="#0891b2" stroke-width="1.9"/>
      <line x1="196" y1="78" x2="232" y2="78" stroke="#0369a1" stroke-width="1.6"/>
      <circle cx="214" cy="78" r="3" fill="#0369a1"/>
      <ellipse cx="177" cy="38" rx="24" ry="13" fill="#fef3c7" stroke="#d97706" stroke-width="1.9"/>
      <line x1="162" y1="33" x2="192" y2="43" stroke="#b45309" stroke-width="1.6"/>
      <circle cx="177" cy="38" r="3" fill="#b45309"/>
      <ellipse cx="103" cy="38" rx="24" ry="13" fill="#e0f2fe" stroke="#0891b2" stroke-width="1.9"/>
      <line x1="88" y1="43" x2="118" y2="33" stroke="#0369a1" stroke-width="1.6"/>
      <circle cx="103" cy="38" r="3" fill="#0369a1"/>
      <ellipse cx="66" cy="78" rx="24" ry="13" fill="#fef3c7" stroke="#d97706" stroke-width="1.9"/>
      <line x1="48" y1="78" x2="84" y2="78" stroke="#b45309" stroke-width="1.6"/>
      <circle cx="66" cy="78" r="3" fill="#b45309"/>
      <ellipse cx="103" cy="118" rx="24" ry="13" fill="#e0f2fe" stroke="#0891b2" stroke-width="1.9"/>
      <line x1="88" y1="113" x2="118" y2="123" stroke="#0369a1" stroke-width="1.6"/>
      <circle cx="103" cy="118" r="3" fill="#0369a1"/>
      <ellipse cx="177" cy="118" rx="24" ry="13" fill="#fef3c7" stroke="#d97706" stroke-width="1.9"/>
      <line x1="162" y1="123" x2="192" y2="113" stroke="#b45309" stroke-width="1.6"/>
      <circle cx="177" cy="118" r="3" fill="#b45309"/>
      <polygon points="140,59 157,68 157,88 140,97 123,88 123,68" fill="#dbeafe" stroke="#1e3a8a" stroke-width="2.1"/>
      <circle cx="140" cy="78" r="6" fill="#0891b2" stroke="#1e3a8a" stroke-width="1.5"/>
      <rect x="131" y="96" width="18" height="10" rx="3" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.5"/>
      <text x="140" y="144" text-anchor="middle" font-size="8.5" font-weight="700" fill="#475569" font-family="Inter,sans-serif">6-Rotor UAV · 2-Axis Gimbal</text>
      <text x="242" y="81" font-size="8" font-weight="600" fill="#0369a1" font-family="Inter,sans-serif">R1</text>
      <text x="26" y="81" font-size="8" font-weight="600" fill="#b45309" font-family="Inter,sans-serif">R4</text>
    </svg>`,
    suggestedFilename: "HexacopterDrone.urdf",
    fallbackCode: `<?xml version="1.0"?>
<robot name="autonomous_hexacopter_uav">
  <material name="carbon_matte">
    <color rgba="0.12 0.14 0.18 1.0"/>
  </material>
  <material name="aerospace_cyan">
    <color rgba="0.06 0.72 0.94 1.0"/>
  </material>
  <material name="safety_amber">
    <color rgba="0.96 0.62 0.04 1.0"/>
  </material>
  <material name="lipo_graphite">
    <color rgba="0.22 0.25 0.32 1.0"/>
  </material>

  <link name="base_link">
    <inertial>
      <mass value="1.85"/>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <inertia ixx="0.024" ixy="0" ixz="0" iyy="0.024" iyz="0" izz="0.041"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.07" radius="0.14"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
    <collision>
      <geometry>
        <cylinder length="0.08" radius="0.15"/>
      </geometry>
    </collision>
  </link>

  <link name="battery_pack">
    <inertial>
      <mass value="1.45"/>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0042" ixy="0" ixz="0" iyy="0.0068" iyz="0" izz="0.0075"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <box size="0.19 0.085 0.065"/>
      </geometry>
      <material name="lipo_graphite"/>
    </visual>
  </link>

  <joint name="battery_mount_joint" type="fixed">
    <parent link="base_link"/>
    <child link="battery_pack"/>
    <origin xyz="0 0 -0.068" rpy="0 0 0"/>
  </joint>

  <link name="gimbal_yaw_link">
    <inertial>
      <mass value="0.18"/>
      <origin xyz="0 0 -0.03" rpy="0 0 0"/>
      <inertia ixx="0.0004" ixy="0" ixz="0" iyy="0.0004" iyz="0" izz="0.0005"/>
    </inertial>
    <visual>
      <origin xyz="0 0 -0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.05" radius="0.032"/>
      </geometry>
      <material name="aerospace_cyan"/>
    </visual>
  </link>

  <joint name="gimbal_yaw_joint" type="revolute">
    <parent link="base_link"/>
    <child link="gimbal_yaw_link"/>
    <origin xyz="0.095 0 -0.055" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-3.14159" upper="3.14159" effort="2.5" velocity="6.0"/>
    <dynamics damping="0.02" friction="0.005"/>
  </joint>

  <link name="camera_gimbal_link">
    <inertial>
      <mass value="0.34"/>
      <origin xyz="0.01 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0006" ixy="0" ixz="0" iyy="0.0007" iyz="0" izz="0.0006"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0"/>
      <geometry>
        <box size="0.075 0.065 0.058"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>

  <joint name="gimbal_pitch_joint" type="revolute">
    <parent link="gimbal_yaw_link"/>
    <child link="camera_gimbal_link"/>
    <origin xyz="0 0 -0.058" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.5708" upper="0.5236" effort="2.0" velocity="5.0"/>
    <dynamics damping="0.015" friction="0.004"/>
  </joint>

  <link name="arm_1">
    <inertial>
      <mass value="0.16"/>
      <origin xyz="0.21 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0024"/>
    </inertial>
    <visual>
      <origin xyz="0.21 0 0" rpy="0 1.5708 0"/>
      <geometry>
        <cylinder length="0.42" radius="0.014"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>
  <joint name="arm_1_joint" type="fixed">
    <parent link="base_link"/>
    <child link="arm_1"/>
    <origin xyz="0 0 0.01" rpy="0 0 0"/>
  </joint>

  <link name="rotor_1">
    <inertial>
      <mass value="0.14"/>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <inertia ixx="0.0005" ixy="0" ixz="0" iyy="0.0005" iyz="0" izz="0.0009"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.012" radius="0.19"/>
      </geometry>
      <material name="aerospace_cyan"/>
    </visual>
  </link>
  <joint name="rotor_1_joint" type="continuous">
    <parent link="arm_1"/>
    <child link="rotor_1"/>
    <origin xyz="0.42 0 0.02" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <dynamics damping="0.002" friction="0.001"/>
  </joint>

  <link name="arm_2">
    <inertial>
      <mass value="0.16"/>
      <origin xyz="0.21 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0024"/>
    </inertial>
    <visual>
      <origin xyz="0.21 0 0" rpy="0 1.5708 0"/>
      <geometry>
        <cylinder length="0.42" radius="0.014"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>
  <joint name="arm_2_joint" type="fixed">
    <parent link="base_link"/>
    <child link="arm_2"/>
    <origin xyz="0 0 0.01" rpy="0 0 1.0472"/>
  </joint>

  <link name="rotor_2">
    <inertial>
      <mass value="0.14"/>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <inertia ixx="0.0005" ixy="0" ixz="0" iyy="0.0005" iyz="0" izz="0.0009"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.012" radius="0.19"/>
      </geometry>
      <material name="safety_amber"/>
    </visual>
  </link>
  <joint name="rotor_2_joint" type="continuous">
    <parent link="arm_2"/>
    <child link="rotor_2"/>
    <origin xyz="0.42 0 0.02" rpy="0 0 0"/>
    <axis xyz="0 0 -1"/>
    <dynamics damping="0.002" friction="0.001"/>
  </joint>

  <link name="arm_3">
    <inertial>
      <mass value="0.16"/>
      <origin xyz="0.21 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0024"/>
    </inertial>
    <visual>
      <origin xyz="0.21 0 0" rpy="0 1.5708 0"/>
      <geometry>
        <cylinder length="0.42" radius="0.014"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>
  <joint name="arm_3_joint" type="fixed">
    <parent link="base_link"/>
    <child link="arm_3"/>
    <origin xyz="0 0 0.01" rpy="0 0 2.0944"/>
  </joint>

  <link name="rotor_3">
    <inertial>
      <mass value="0.14"/>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <inertia ixx="0.0005" ixy="0" ixz="0" iyy="0.0005" iyz="0" izz="0.0009"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.012" radius="0.19"/>
      </geometry>
      <material name="aerospace_cyan"/>
    </visual>
  </link>
  <joint name="rotor_3_joint" type="continuous">
    <parent link="arm_3"/>
    <child link="rotor_3"/>
    <origin xyz="0.42 0 0.02" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <dynamics damping="0.002" friction="0.001"/>
  </joint>

  <link name="arm_4">
    <inertial>
      <mass value="0.16"/>
      <origin xyz="0.21 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0024"/>
    </inertial>
    <visual>
      <origin xyz="0.21 0 0" rpy="0 1.5708 0"/>
      <geometry>
        <cylinder length="0.42" radius="0.014"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>
  <joint name="arm_4_joint" type="fixed">
    <parent link="base_link"/>
    <child link="arm_4"/>
    <origin xyz="0 0 0.01" rpy="0 0 3.14159"/>
  </joint>

  <link name="rotor_4">
    <inertial>
      <mass value="0.14"/>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <inertia ixx="0.0005" ixy="0" ixz="0" iyy="0.0005" iyz="0" izz="0.0009"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.012" radius="0.19"/>
      </geometry>
      <material name="safety_amber"/>
    </visual>
  </link>
  <joint name="rotor_4_joint" type="continuous">
    <parent link="arm_4"/>
    <child link="rotor_4"/>
    <origin xyz="0.42 0 0.02" rpy="0 0 0"/>
    <axis xyz="0 0 -1"/>
    <dynamics damping="0.002" friction="0.001"/>
  </joint>

  <link name="arm_5">
    <inertial>
      <mass value="0.16"/>
      <origin xyz="0.21 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0024"/>
    </inertial>
    <visual>
      <origin xyz="0.21 0 0" rpy="0 1.5708 0"/>
      <geometry>
        <cylinder length="0.42" radius="0.014"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>
  <joint name="arm_5_joint" type="fixed">
    <parent link="base_link"/>
    <child link="arm_5"/>
    <origin xyz="0 0 0.01" rpy="0 0 4.18879"/>
  </joint>

  <link name="rotor_5">
    <inertial>
      <mass value="0.14"/>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <inertia ixx="0.0005" ixy="0" ixz="0" iyy="0.0005" iyz="0" izz="0.0009"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.012" radius="0.19"/>
      </geometry>
      <material name="aerospace_cyan"/>
    </visual>
  </link>
  <joint name="rotor_5_joint" type="continuous">
    <parent link="arm_5"/>
    <child link="rotor_5"/>
    <origin xyz="0.42 0 0.02" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <dynamics damping="0.002" friction="0.001"/>
  </joint>

  <link name="arm_6">
    <inertial>
      <mass value="0.16"/>
      <origin xyz="0.21 0 0" rpy="0 0 0"/>
      <inertia ixx="0.0002" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0024"/>
    </inertial>
    <visual>
      <origin xyz="0.21 0 0" rpy="0 1.5708 0"/>
      <geometry>
        <cylinder length="0.42" radius="0.014"/>
      </geometry>
      <material name="carbon_matte"/>
    </visual>
  </link>
  <joint name="arm_6_joint" type="fixed">
    <parent link="base_link"/>
    <child link="arm_6"/>
    <origin xyz="0 0 0.01" rpy="0 0 5.23599"/>
  </joint>

  <link name="rotor_6">
    <inertial>
      <mass value="0.14"/>
      <origin xyz="0 0 0.02" rpy="0 0 0"/>
      <inertia ixx="0.0005" ixy="0" ixz="0" iyy="0.0005" iyz="0" izz="0.0009"/>
    </inertial>
    <visual>
      <origin xyz="0 0 0.025" rpy="0 0 0"/>
      <geometry>
        <cylinder length="0.012" radius="0.19"/>
      </geometry>
      <material name="safety_amber"/>
    </visual>
  </link>
  <joint name="rotor_6_joint" type="continuous">
    <parent link="arm_6"/>
    <child link="rotor_6"/>
    <origin xyz="0.42 0 0.02" rpy="0 0 0"/>
    <axis xyz="0 0 -1"/>
    <dynamics damping="0.002" friction="0.001"/>
  </joint>
</robot>
`,
  },

  {
    id: "vr-wind-turbine",
    title: "5 MW Wind Turbine & Gearbox (VR 3D)",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "mechanics",
    packageName: "VR-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "5 MW variable-speed pitch-controlled offshore wind turbine coupling aerodynamic rotor torque, 2-mass flexible drivetrain, 1:97 nacelle planetary gearbox, generator torque control, and PI blade pitch regulation.",
    nodeCount: 5,
    edgeCount: 6,
    keywords: [
      "vr",
      "rotunda",
      "3d",
      "wind",
      "turbine",
      "gearbox",
      "drivetrain",
      "pitch",
      "offshore",
      "renewable",
      "modelica",
    ],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <path d="M16 42 H38 M12 56 H34 M16 70 H38" stroke="#0891b2" stroke-width="1.6" stroke-linecap="round"/>
      <path d="M35 39 L40 42 L35 45 M31 53 L36 56 L31 59 M35 67 L40 70 L35 73" stroke="#0891b2" stroke-width="1.5" stroke-linecap="round"/>
      <polygon points="73,60 79,60 85,132 67,132" fill="#e2e8f0" stroke="#475569" stroke-width="1.8"/>
      <path d="M28 134 Q52 128 76 134 T124 134" stroke="#0284c7" stroke-width="1.8" stroke-linecap="round"/>
      <path d="M76 54 L72 14 L80 14 Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M76 54 L110 73 L105 80 Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M76 54 L47 80 L42 73 Z" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="76" cy="54" r="6.5" fill="#2563eb" stroke="#1e3a8a" stroke-width="1.8"/>
      <line x1="83" y1="54" x2="128" y2="54" stroke="#2563eb" stroke-width="2.4"/>
      <rect x="128" y="38" width="54" height="32" rx="4" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.9"/>
      <text x="155" y="52" text-anchor="middle" font-size="8.5" font-weight="700" fill="#0c4a6e" font-family="Inter,sans-serif">1:97 Gear</text>
      <text x="155" y="63" text-anchor="middle" font-size="7.5" font-weight="600" fill="#475569" font-family="Inter,sans-serif">Planetary</text>
      <line x1="182" y1="54" x2="206" y2="54" stroke="#2563eb" stroke-width="2.4"/>
      <rect x="206" y="38" width="56" height="32" rx="4" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.9"/>
      <text x="234" y="52" text-anchor="middle" font-size="8.5" font-weight="700" fill="#1e3a8a" font-family="Inter,sans-serif">5 MW Gen</text>
      <text x="234" y="63" text-anchor="middle" font-size="7.5" font-weight="600" fill="#1d4ed8" font-family="Inter,sans-serif">P_elec</text>
      <rect x="136" y="96" width="82" height="28" rx="4" fill="#fef3c7" stroke="#d97706" stroke-width="1.8"/>
      <text x="177" y="113" text-anchor="middle" font-size="8.5" font-weight="700" fill="#92400e" font-family="Inter,sans-serif">Pitch PI Control</text>
      <path d="M234 70 V110 H218" stroke="#d97706" stroke-width="1.7" stroke-dasharray="3 2"/>
      <path d="M136 110 H102 V68" stroke="#d97706" stroke-width="1.7" stroke-dasharray="3 2"/>
      <text x="24" y="29" font-size="8" font-weight="600" fill="#0369a1" font-family="Inter,sans-serif">v_wind</text>
    </svg>`,
    suggestedFilename: "WindTurbine5MW.mo",
    fallbackCode: `model OffshoreWindTurbine5MW "5 MW variable-speed wind turbine drivetrain, nacelle gearbox & blade pitch controller"
  parameter Real rho = 1.225 "Air density (kg/m3)";
  parameter Real R_blade = 63.0 "Rotor blade radius (m)";
  parameter Real N_gear = 97.0 "Nacelle planetary gearbox ratio";
  parameter Real J_rotor = 3.54e7 "Low-speed rotor inertia (kg*m2)";
  parameter Real J_gen = 534.0 "High-speed generator inertia (kg*m2)";
  parameter Real K_shaft = 8.67e8 "Main shaft torsional stiffness (N*m/rad)";
  parameter Real D_shaft = 6.21e6 "Main shaft torsional damping (N*m*s/rad)";
  parameter Real eta_gear = 0.965 "Gearbox & converter efficiency";
  parameter Real v_wind_mean = 13.5 "Mean hub-height wind speed (m/s)";
  parameter Real v_gust_amp = 2.6 "Turbulent gust amplitude (m/s)";
  parameter Real omega_ref = 1.267 "Rated rotor speed setpoint (rad/s, ~12.1 rpm)";
  parameter Real P_rated = 5.0e6 "Rated electrical output (W)";
  parameter Real Kp_pitch = 22.0 "Blade pitch proportional gain (deg*s/rad)";
  parameter Real Ki_pitch = 5.5 "Blade pitch integral gain (deg/rad)";
  parameter Real tau_pitch = 0.35 "Hydraulic pitch actuator lag (s)";

  Real omega_r(start = 1.18) "Rotor low-speed shaft velocity (rad/s)";
  Real omega_g(start = 114.46) "Generator high-speed shaft velocity (rad/s)";
  Real theta_twist(start = 0.0042) "Drivetrain torsional shaft twist (rad)";
  Real beta_deg(start = 4.5) "Collective blade pitch angle (deg)";
  Real pitch_int(start = 4.5) "Blade pitch PI integrator state (deg)";

  Real v_wind "Hub-height wind speed (m/s)";
  Real tsr "Rotor tip-speed ratio";
  Real Cp "Aerodynamic power coefficient";
  Real T_aero "Aerodynamic rotor torque (N*m)";
  Real T_shaft "Low-speed shaft torsional torque (N*m)";
  Real T_gen "High-speed generator reaction torque (N*m)";
  Real beta_raw "Unclamped blade pitch command (deg)";
  Real beta_cmd "Clamped blade pitch command (deg)";
  Real P_elec_MW "Net electrical power output (MW)";
  Real rpm_rotor "Rotor speed (rpm)";
equation
  v_wind = v_wind_mean + v_gust_amp * sin(0.35 * time);
  tsr = omega_r * R_blade / (if v_wind > 1.0 then v_wind else 1.0);
  Cp = max(0.05, 0.48 * exp(-0.045 * (tsr - 7.5) * (tsr - 7.5)) * exp(-0.058 * beta_deg));

  T_aero = 0.5 * rho * 3.14159265 * R_blade * R_blade * v_wind * v_wind * v_wind * Cp
           / (if omega_r > 0.2 then omega_r else 0.2);

  T_shaft = K_shaft * theta_twist + D_shaft * (omega_r - omega_g / N_gear);
  T_gen = P_rated / (eta_gear * (if omega_g > 10.0 then omega_g else 10.0));

  der(theta_twist) = omega_r - omega_g / N_gear;
  J_rotor * der(omega_r) = T_aero - T_shaft;
  J_gen * der(omega_g) = (T_shaft / N_gear) - T_gen;

  der(pitch_int) = Ki_pitch * (omega_r - omega_ref);
  beta_raw = pitch_int + Kp_pitch * (omega_r - omega_ref);
  beta_cmd = if beta_raw < 0.0 then 0.0 else (if beta_raw > 28.0 then 28.0 else beta_raw);
  tau_pitch * der(beta_deg) = beta_cmd - beta_deg;

  P_elec_MW = eta_gear * T_gen * omega_g * 1.0e-6;
  rpm_rotor = omega_r * 9.54929659;

  annotation(experiment(StartTime = 0, StopTime = 30, Interval = 0.1));
end OffshoreWindTurbine5MW;
`,
  },

  {
    id: "vr-ev-battery-cooling",
    title: "800V EV Liquid-Cooled Battery Pack (VR 3D)",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "fluids-thermal",
    packageName: "VR-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "800V 100 kWh EV traction battery pack coupling OCV + RC polarization electro-chemistry, Joule heat generation, serpentine liquid cold-plate conduction, and proportional glycol pump cooling.",
    nodeCount: 5,
    edgeCount: 6,
    keywords: [
      "vr",
      "rotunda",
      "3d",
      "ev",
      "battery",
      "800v",
      "thermal",
      "cooling",
      "cold-plate",
      "glycol",
      "automotive",
      "modelica",
    ],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="24" y="24" width="144" height="50" rx="5" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.9"/>
      <rect x="33" y="34" width="26" height="32" rx="2" fill="#dbeafe" stroke="#2563eb" stroke-width="1.5"/>
      <rect x="65" y="34" width="26" height="32" rx="2" fill="#dbeafe" stroke="#2563eb" stroke-width="1.5"/>
      <rect x="97" y="34" width="26" height="32" rx="2" fill="#fef3c7" stroke="#d97706" stroke-width="1.5"/>
      <rect x="129" y="34" width="26" height="32" rx="2" fill="#fee2e2" stroke="#dc2626" stroke-width="1.5"/>
      <text x="96" y="18" text-anchor="middle" font-size="8.5" font-weight="700" fill="#1e3a8a" font-family="Inter,sans-serif">800V Prismatic Cell Stack</text>
      <path d="M52 74 V84 M96 74 V84 M140 74 V84" stroke="#dc2626" stroke-width="1.8" stroke-dasharray="2.5 2"/>
      <rect x="24" y="84" width="144" height="44" rx="5" fill="#ecfeff" stroke="#0891b2" stroke-width="1.9"/>
      <path d="M36 96 H154 V106 H42 V116 H156" stroke="#0284c7" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      <text x="96" y="143" text-anchor="middle" font-size="8.5" font-weight="700" fill="#0c4a6e" font-family="Inter,sans-serif">Serpentine Liquid Cold-Plate</text>
      <path d="M168 116 H204" stroke="#dc2626" stroke-width="2.2"/>
      <circle cx="222" cy="116" r="16" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.9"/>
      <polygon points="217,110 230,116 217,122" fill="#0369a1"/>
      <text x="222" y="143" text-anchor="middle" font-size="8" font-weight="700" fill="#0369a1" font-family="Inter,sans-serif">Pump</text>
      <path d="M222 100 V68" stroke="#dc2626" stroke-width="2"/>
      <rect x="192" y="32" width="60" height="36" rx="5" fill="#e0f2fe" stroke="#0284c7" stroke-width="1.9"/>
      <text x="222" y="48" text-anchor="middle" font-size="8.5" font-weight="700" fill="#0c4a6e" font-family="Inter,sans-serif">Chiller</text>
      <text x="222" y="60" text-anchor="middle" font-size="7.5" font-weight="600" fill="#0369a1" font-family="Inter,sans-serif">Glycol</text>
      <path d="M192 50 H178 V96 H168" stroke="#0284c7" stroke-width="2"/>
    </svg>`,
    suggestedFilename: "EvBatteryCooling.mo",
    fallbackCode: `model EVBatteryPackCooling800V "800V EV traction battery electro-thermal & liquid cold-plate cooling model"
  parameter Real Q_nom_Ah = 125.0 "Nominal pack capacity (Ah, ~100 kWh at 800V)";
  parameter Real R0_ref = 0.042 "Pack ohmic internal resistance at 25 degC (Ohm)";
  parameter Real R1 = 0.018 "RC polarization resistance (Ohm)";
  parameter Real C1 = 1800.0 "RC polarization capacitance (F)";
  parameter Real C_cell = 4.2e5 "Prismatic cell stack thermal mass (J/K)";
  parameter Real C_plate = 6.5e4 "Serpentine aluminum cold-plate thermal mass (J/K)";
  parameter Real UA_cell_plate = 950.0 "Cell-to-cold-plate thermal conductance (W/K)";
  parameter Real UA_amb = 18.0 "Pack enclosure ambient conductance (W/K)";
  parameter Real cp_coolant = 3450.0 "50/50 water-glycol specific heat (J/(kg*K))";
  parameter Real T_inlet = 293.15 "Chiller coolant inlet temperature (K, 20 degC)";
  parameter Real T_target = 306.15 "Target cell temperature setpoint (K, 33 degC)";
  parameter Real T_amb = 298.15 "Ambient underbody air temperature (K, 25 degC)";
  parameter Real I_base = 260.0 "Sustained highway/fast-charge current (A)";
  parameter Real I_pulse = 140.0 "Acceleration/regen current modulation (A)";

  Real soc(start = 0.85) "Pack State of Charge (0..1)";
  Real V_rc(start = 0.0) "RC polarization overpotential (V)";
  Real T_cell(start = 298.15) "Cell core temperature (K)";
  Real T_plate(start = 295.15) "Liquid cold-plate temperature (K)";

  Real I_pack "Pack discharge current (A)";
  Real V_ocv "Pack open-circuit voltage (V)";
  Real R0 "Temperature-dependent ohmic resistance (Ohm)";
  Real V_term "Pack terminal voltage (V)";
  Real P_elec_kW "Pack electrical power output (kW)";
  Real Q_gen "Total electrochemical Joule heat generation (W)";
  Real m_dot_raw "Unclamped glycol coolant pump flow command (kg/s)";
  Real m_dot_coolant "Clamped coolant mass flow rate (kg/s)";
  Real Q_cooling "Heat rejected into liquid cold-plate loop (W)";
  Real T_cell_C "Cell core temperature (degC)";
  Real T_plate_C "Cold-plate temperature (degC)";
equation
  I_pack = I_base + I_pulse * sin(0.04 * time);
  der(soc) = -I_pack / (Q_nom_Ah * 3600.0);

  V_ocv = 720.0 + 135.0 * soc - 28.0 * (1.0 - soc) * (1.0 - soc);
  R0 = R0_ref * (1.0 - 0.004 * (T_cell - 298.15));
  C1 * der(V_rc) = I_pack - V_rc / R1;
  V_term = V_ocv - I_pack * R0 - V_rc;
  P_elec_kW = V_term * I_pack * 1.0e-3;

  Q_gen = I_pack * I_pack * R0 + (V_rc * V_rc) / R1;

  m_dot_raw = 0.12 + 0.045 * (T_cell - T_target);
  m_dot_coolant = if m_dot_raw < 0.08 then 0.08 else (if m_dot_raw > 0.65 then 0.65 else m_dot_raw);
  Q_cooling = m_dot_coolant * cp_coolant * (T_plate - T_inlet) * 0.72;

  C_cell * der(T_cell) = Q_gen - UA_cell_plate * (T_cell - T_plate) - UA_amb * (T_cell - T_amb);
  C_plate * der(T_plate) = UA_cell_plate * (T_cell - T_plate) - Q_cooling;

  T_cell_C = T_cell - 273.15;
  T_plate_C = T_plate - 273.15;

  annotation(experiment(StartTime = 0, StopTime = 600, Interval = 2));
end EVBatteryPackCooling800V;
`,
  },

  {
    id: "vr-orbital-satellite",
    title: "LEO Orbital Satellite & ADCS (VR 3D)",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "control",
    packageName: "VR-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "Low-Earth-Orbit (LEO) spacecraft combining reaction-wheel attitude slew control (ADCS), wheel momentum exchange, and sunlit-to-eclipse radiative thermal balance.",
    nodeCount: 5,
    edgeCount: 6,
    keywords: [
      "vr",
      "rotunda",
      "3d",
      "satellite",
      "orbital",
      "leo",
      "adcs",
      "reaction-wheel",
      "spacecraft",
      "attitude",
      "eclipse",
      "modelica",
    ],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <path d="M18 144 Q140 110 262 144" stroke="#0284c7" stroke-width="2.2" fill="#e0f2fe"/>
      <path d="M36 124 Q140 94 244 124" stroke="#64748b" stroke-width="1.3" stroke-dasharray="4 3"/>
      <rect x="20" y="50" width="78" height="34" rx="2" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.8"/>
      <path d="M40 50 V84 M60 50 V84 M80 50 V84 M20 67 H98" stroke="#2563eb" stroke-width="1.1"/>
      <line x1="98" y1="67" x2="112" y2="67" stroke="#475569" stroke-width="3"/>
      <rect x="182" y="50" width="78" height="34" rx="2" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.8"/>
      <path d="M202 50 V84 M222 50 V84 M242 50 V84 M182 67 H260" stroke="#2563eb" stroke-width="1.1"/>
      <line x1="168" y1="67" x2="182" y2="67" stroke="#475569" stroke-width="3"/>
      <rect x="112" y="40" width="56" height="54" rx="5" fill="#fef3c7" stroke="#d97706" stroke-width="2"/>
      <circle cx="140" cy="67" r="15" fill="#fffbeb" stroke="#b45309" stroke-width="1.9"/>
      <circle cx="140" cy="67" r="5" fill="#d97706"/>
      <path d="M132 56 A13 13 0 0 1 151 60" stroke="#2563eb" stroke-width="1.8" stroke-linecap="round"/>
      <path d="M132 94 L140 106 L148 94" stroke="#475569" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M128 106 Q140 113 152 106" stroke="#0369a1" stroke-width="1.8"/>
      <text x="59" y="42" text-anchor="middle" font-size="8" font-weight="600" fill="#1e3a8a" font-family="Inter,sans-serif">Solar Wing</text>
      <text x="140" y="31" text-anchor="middle" font-size="8.5" font-weight="700" fill="#92400e" font-family="Inter,sans-serif">ADCS Bus · RW</text>
      <text x="221" y="42" text-anchor="middle" font-size="8" font-weight="600" fill="#1e3a8a" font-family="Inter,sans-serif">Radiator</text>
      <text x="140" y="140" text-anchor="middle" font-size="8" font-weight="700" fill="#0369a1" font-family="Inter,sans-serif">LEO 90 min Orbit</text>
    </svg>`,
    suggestedFilename: "OrbitalSatelliteBus.mo",
    fallbackCode: `model OrbitalSatelliteADCS "LEO spacecraft reaction-wheel ADCS slew & solar eclipse thermal balance"
  parameter Real I_sc = 42.0 "Spacecraft bus moment of inertia (kg*m2)";
  parameter Real I_rw = 0.035 "Reaction wheel rotor inertia (kg*m2)";
  parameter Real theta_cmd = 0.5236 "Target attitude slew angle (rad, 30 deg)";
  parameter Real Kp_adcs = 6.4 "ADCS attitude proportional gain (N*m/rad)";
  parameter Real Kd_adcs = 14.5 "ADCS angular rate derivative gain (N*m*s/rad)";
  parameter Real tau_rw_max = 0.25 "Reaction wheel peak torque limit (N*m)";
  parameter Real T_orbit = 5400.0 "LEO orbital period (s, 90 min)";
  parameter Real S_solar = 1361.0 "AM0 solar constant (W/m2)";
  parameter Real A_panel = 2.4 "Projected solar wing area (m2)";
  parameter Real alpha_s = 0.72 "Solar absorptivity";
  parameter Real eps_ir = 0.82 "Radiator infrared emissivity";
  parameter Real A_rad = 1.6 "Thermal radiator louver area (m2)";
  parameter Real sigma_sb = 5.670374e-8 "Stefan-Boltzmann constant (W/(m2*K4))";
  parameter Real C_bus = 38000.0 "Spacecraft thermal capacitance (J/K)";
  parameter Real Q_avionics = 185.0 "Internal payload & ADCS heat load (W)";

  Real theta(start = 0.0) "Spacecraft attitude angle (rad)";
  Real omega_sc(start = 0.0) "Spacecraft angular rate (rad/s)";
  Real omega_rw(start = 0.0) "Reaction wheel angular speed (rad/s)";
  Real T_bus(start = 295.0) "Spacecraft bus temperature (K)";

  Real tau_cmd "Unclamped PD attitude torque command (N*m)";
  Real tau_rw "Reaction wheel applied torque (N*m)";
  Real sunlight "Orbital solar illumination factor (1=sunlit, 0=eclipse)";
  Real Q_solar "Absorbed solar flux (W)";
  Real Q_rad "Deep-space infrared radiation (W)";
  Real theta_deg "Spacecraft pointing angle (deg)";
  Real rpm_rw "Reaction wheel speed (rpm)";
  Real T_bus_C "Spacecraft bus temperature (degC)";
equation
  tau_cmd = Kp_adcs * (theta_cmd - theta) - Kd_adcs * omega_sc;
  tau_rw = if tau_cmd > tau_rw_max then tau_rw_max else (if tau_cmd < -tau_rw_max then -tau_rw_max else tau_cmd);

  der(theta) = omega_sc;
  I_sc * der(omega_sc) = tau_rw - 0.002 * omega_sc;
  I_rw * der(omega_rw) = -tau_rw - 1.0e-5 * omega_rw;

  sunlight = if sin(2.0 * 3.14159265 * time / T_orbit) > -0.35 then 1.0 else 0.0;
  Q_solar = sunlight * alpha_s * S_solar * A_panel * 0.28;
  Q_rad = eps_ir * sigma_sb * A_rad * T_bus * T_bus * T_bus * T_bus;
  C_bus * der(T_bus) = Q_solar + Q_avionics - Q_rad;

  theta_deg = theta * 57.2957795;
  rpm_rw = omega_rw * 9.54929659;
  T_bus_C = T_bus - 273.15;

  annotation(experiment(StartTime = 0, StopTime = 5400, Interval = 10));
end OrbitalSatelliteADCS;
`,
  },

  {
    id: "vr-step-aerospace-bracket",
    title: "Aerospace Ribbed Bracket (STEP / VR 3D)",
    dialect: "step",
    dialectLabel: "STEP",
    category: "robotics-cad",
    packageName: "VR-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "ISO 10303-21 AP242 Ti-6Al-4V aerospace actuator housing manifold B-Rep solid ready for 3D inspection, section cutting, and VR Rotunda walkthroughs.",
    nodeCount: 6,
    edgeCount: 12,
    keywords: ["vr", "rotunda", "3d", "step", "cad", "brep", "aerospace", "bracket", "titanium", "iso-10303", "solid"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <polygon points="56,96 144,126 226,90 138,60" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.9" stroke-linejoin="round"/>
      <polygon points="56,96 144,126 144,140 56,110" fill="#bfdbfe" stroke="#1d4ed8" stroke-width="1.8" stroke-linejoin="round"/>
      <polygon points="144,126 226,90 226,104 144,140" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.8" stroke-linejoin="round"/>
      <polygon points="104,76 144,90 144,34 104,20" fill="#dbeafe" stroke="#1e3a8a" stroke-width="1.9" stroke-linejoin="round"/>
      <polygon points="144,90 164,81 164,25 144,34" fill="#93c5fd" stroke="#1e3a8a" stroke-width="1.9" stroke-linejoin="round"/>
      <polygon points="104,20 144,34 164,25 124,11" fill="#eff6ff" stroke="#1e3a8a" stroke-width="1.8" stroke-linejoin="round"/>
      <polygon points="104,76 80,92 104,100" fill="#bae6fd" stroke="#0369a1" stroke-width="1.6" stroke-linejoin="round"/>
      <ellipse cx="124" cy="54" rx="9" ry="12" fill="#f8fafc" stroke="#1d4ed8" stroke-width="1.8"/>
      <ellipse cx="182" cy="96" rx="10" ry="5.5" fill="#f8fafc" stroke="#0369a1" stroke-width="1.6"/>
      <ellipse cx="136" cy="112" rx="10" ry="5.5" fill="#f8fafc" stroke="#0369a1" stroke-width="1.6"/>
      <path d="M56 124 L144 152" stroke="#64748b" stroke-width="1.2" stroke-dasharray="3 2"/>
      <text x="192" y="34" font-size="8.5" font-weight="700" fill="#1e3a8a" font-family="Inter,sans-serif">AP242 B-Rep</text>
      <text x="192" y="46" font-size="7.5" font-weight="600" fill="#475569" font-family="Inter,sans-serif">Ti-6Al-4V · 100×60</text>
    </svg>`,
    suggestedFilename: "AerospaceBracket.step",
    fallbackCode: `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Aerospace Ti-6Al-4V Bracket','AP242 Manifold B-Rep'),'2;1');
FILE_NAME('Aerospace_Bracket.step','2026-01-01T00:00:00',('ModelScript'),(''),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = PRODUCT('AEROSPACE_BRACKET','Aerospace Actuator Bracket','',());
#101 = CARTESIAN_POINT('P1',(-50.0,-30.0,0.0));
#102 = CARTESIAN_POINT('P2',( 50.0,-30.0,0.0));
#103 = CARTESIAN_POINT('P3',( 50.0, 30.0,0.0));
#104 = CARTESIAN_POINT('P4',(-50.0, 30.0,0.0));
#105 = CARTESIAN_POINT('P5',(-50.0,-30.0,15.0));
#106 = CARTESIAN_POINT('P6',( 50.0,-30.0,15.0));
#107 = CARTESIAN_POINT('P7',( 50.0, 30.0,15.0));
#108 = CARTESIAN_POINT('P8',(-50.0, 30.0,15.0));
#201 = POLY_LOOP('BOT',(#101,#104,#103,#102));
#202 = POLY_LOOP('TOP',(#105,#106,#107,#108));
#203 = POLY_LOOP('FRONT',(#101,#102,#106,#105));
#204 = POLY_LOOP('RIGHT',(#102,#103,#107,#106));
#205 = POLY_LOOP('BACK',(#103,#104,#108,#107));
#206 = POLY_LOOP('LEFT',(#104,#101,#105,#108));
#301 = FACE_OUTER_BOUND('',#201,.T.);
#302 = FACE_OUTER_BOUND('',#202,.T.);
#303 = FACE_OUTER_BOUND('',#203,.T.);
#304 = FACE_OUTER_BOUND('',#204,.T.);
#305 = FACE_OUTER_BOUND('',#205,.T.);
#306 = FACE_OUTER_BOUND('',#206,.T.);
#401 = ADVANCED_FACE('Bottom',(#301),#1,.T.);
#402 = ADVANCED_FACE('Top',(#302),#1,.T.);
#403 = ADVANCED_FACE('Front',(#303),#1,.T.);
#404 = ADVANCED_FACE('Right',(#304),#1,.T.);
#405 = ADVANCED_FACE('Back',(#305),#1,.T.);
#406 = ADVANCED_FACE('Left',(#306),#1,.T.);
#501 = CLOSED_SHELL('Shell',(#401,#402,#403,#404,#405,#406));
#601 = MANIFOLD_SOLID_BREP('AerospaceBracket',#501);
ENDSEC;
END-ISO-10303-21;
`,
  },

  {
    id: "vr-pelagos-octopus",
    title: "Pelagos OC-8 Subsea Robotic Octopus (VR 3D)",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "robotics-cad",
    packageName: "VR-Showcase",
    packageVersion: "1.0.0",
    bundledByDefault: true,
    summary:
      "Acausal multi-body + fluid siphon Modelica starter template for Pelagos OC-8 (8 arms, 202 segments, 489 wheels): connects SeawaterIntake, BrushlessPumpDrive, SwashplatePump7Piston, SiphonJetNozzle (2.68 m/s, 6.0 N), BallastDepthActuator, 4-DOF MantleRigidBody, and ArticulatedArmBank with Arm 3 magnetic detach/reconnect.",
    nodeCount: 8,
    edgeCount: 12,
    keywords: [
      "vr",
      "rotunda",
      "3d",
      "pelagos",
      "oc-8",
      "octopus",
      "rov",
      "subsea",
      "robotics",
      "multibody",
      "fluid",
      "siphon",
      "swashplate",
      "pump",
      "modelica",
    ],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <path d="M22 68 C22 24 62 14 96 14 C130 14 156 28 156 68 L156 90 L22 90 Z" fill="#f8fafc" stroke="#475569" stroke-width="1.9"/>
      <text x="89" y="28" text-anchor="middle" font-size="8.2" font-weight="700" fill="#334155" font-family="Inter,sans-serif">Ceramic Mantle</text>
      <rect x="34" y="36" width="110" height="44" rx="5" fill="#ecfdf5" stroke="#059669" stroke-width="1.8"/>
      <line x1="42" y1="58" x2="64" y2="58" stroke="#047857" stroke-width="2"/>
      <line x1="56" y1="45" x2="64" y2="71" stroke="#059669" stroke-width="2.6" stroke-linecap="round"/>
      <line x1="60" y1="49" x2="73" y2="49" stroke="#10b981" stroke-width="1.6"/>
      <line x1="62" y1="58" x2="75" y2="58" stroke="#10b981" stroke-width="1.6"/>
      <line x1="63" y1="67" x2="73" y2="67" stroke="#10b981" stroke-width="1.6"/>
      <text x="108" y="54" text-anchor="middle" font-size="8" font-weight="700" fill="#065f46" font-family="Inter,sans-serif">7-Piston Pump</text>
      <text x="108" y="66" text-anchor="middle" font-size="7.2" font-weight="600" fill="#047857" font-family="Inter,sans-serif">Swashplate 0.28 rad</text>
      <line x1="144" y1="58" x2="176" y2="58" stroke="#0284c7" stroke-width="2.4"/>
      <polygon points="176,58 170,54 170,62" fill="#0284c7"/>
      <polygon points="176,42 222,48 222,68 176,74" fill="#ecfeff" stroke="#0891b2" stroke-width="1.9" stroke-linejoin="round"/>
      <text x="200" y="34" text-anchor="middle" font-size="8.2" font-weight="700" fill="#0e7490" font-family="Inter,sans-serif">Siphon Thruster</text>
      <text x="198" y="60" text-anchor="middle" font-size="7.6" font-weight="700" fill="#155e75" font-family="Inter,sans-serif">2.68 m/s</text>
      <text x="198" y="84" text-anchor="middle" font-size="7.2" font-weight="600" fill="#0369a1" font-family="Inter,sans-serif">6.0 N Burst</text>
      <path d="M226 52 Q242 48 264 46" stroke="#06b6d4" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="4 2.5"/>
      <path d="M226 58 H268" stroke="#0891b2" stroke-width="2.2" stroke-linecap="round"/>
      <path d="M226 64 Q242 68 264 70" stroke="#06b6d4" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="4 2.5"/>
      <polygon points="270,58 263,54.5 263,61.5" fill="#0891b2"/>
      <line x1="54" y1="90" x2="54" y2="104" stroke="#ea580c" stroke-width="2"/>
      <line x1="89" y1="90" x2="89" y2="104" stroke="#ea580c" stroke-width="2"/>
      <line x1="124" y1="90" x2="124" y2="104" stroke="#ea580c" stroke-width="2"/>
      <rect x="18" y="104" width="138" height="40" rx="5" fill="#fff7ed" stroke="#ea580c" stroke-width="1.8"/>
      <path d="M28 115 Q52 109 76 115 T124 115 L144 115" stroke="#f97316" stroke-width="2" stroke-linecap="round"/>
      <circle cx="38" cy="113" r="2.3" fill="#ea580c"/><circle cx="64" cy="113" r="2.3" fill="#ea580c"/>
      <circle cx="90" cy="115" r="2.3" fill="#ea580c"/><circle cx="116" cy="115" r="2.3" fill="#ea580c"/>
      <text x="87" y="129" text-anchor="middle" font-size="8.2" font-weight="700" fill="#9a3412" font-family="Inter,sans-serif">8 Arm Chains</text>
      <text x="87" y="139.5" text-anchor="middle" font-size="7.3" font-weight="600" fill="#c2410c" font-family="Inter,sans-serif">202 Links · 489 Wheels</text>
      <line x1="156" y1="124" x2="176" y2="124" stroke="#7c3aed" stroke-width="2" stroke-dasharray="3 2.5"/>
      <circle cx="166" cy="124" r="4.5" fill="#f5f3ff" stroke="#7c3aed" stroke-width="1.7"/>
      <rect x="176" y="104" width="92" height="40" rx="5" fill="#f5f3ff" stroke="#7c3aed" stroke-width="1.8"/>
      <text x="222" y="118" text-anchor="middle" font-size="8" font-weight="700" fill="#5b21b6" font-family="Inter,sans-serif">Arm 3 Collar</text>
      <text x="222" y="129" text-anchor="middle" font-size="7.2" font-weight="600" fill="#6d28d9" font-family="Inter,sans-serif">Magnetic Detach</text>
      <text x="222" y="139" text-anchor="middle" font-size="6.8" font-weight="600" fill="#7c3aed" font-family="Inter,sans-serif">6.0s → 12.8s Auto</text>
    </svg>`,
    suggestedFilename: "PelagosOC8Octopus.mo",
    fallbackCode: `model PelagosOC8SubseaOctopus "Pelagos OC-8 8-arm subsea robotic octopus — coupled multi-body + 7-piston swashplate fluid siphon starter template"

  // ── Acausal Physical Connectors ──────────────────────────────────────────

  connector FluidPort "Acausal incompressible seawater hydraulic port"
    Real p "Static seawater pressure [Pa]";
    flow Real m_flow "Seawater mass flow rate into component [kg/s]";
  end FluidPort;

  connector RotationalShaft "Acausal 1D rotational drive flange for the 7-piston swashplate shaft"
    Real phi "Shaft rotation angle [rad]";
    flow Real tau "Shaft torque into component [N*m]";
  end RotationalShaft;

  connector SurgeFlange "Acausal 1D multi-body hydrodynamic surge coupling (swim axis)"
    Real s "Forward surge displacement [m]";
    flow Real f "Axial propulsion / reaction force [N]";
  end SurgeFlange;

  connector HeaveFlange "Acausal 1D multi-body hydrodynamic heave coupling (depth axis)"
    Real z "Subsea operating depth below surface [m]";
    flow Real f_z "Vertical ballast / heave force [N]";
  end HeaveFlange;

  connector ArmMountFlange "Acausal multi-body arm-to-mantle roll torque coupling (supports Arm 3 magnetic detach)"
    Real roll "Mantle roll attitude angle [rad]";
    flow Real tau_roll "Net arm-chain roll reaction torque on mantle [N*m]";
  end ArmMountFlange;

  // ── Subsystem Models ─────────────────────────────────────────────────────

  model SeawaterIntake "Ambient hydrostatic seawater intake boundary"
    FluidPort port_out "Suction outlet to 7-piston swashplate pump";
    input Real depthM "Instantaneous vehicle depth [m]";
    parameter Real p_atm = 101325.0 "Sea-level atmospheric pressure [Pa]";
    parameter Real rhoSea = 1025.0 "Ambient seawater density [kg/m3]";
    parameter Real g = 9.81 "Gravitational acceleration [m/s2]";
  equation
    port_out.p = p_atm + rhoSea * g * max(0.0, depthM);
  end SeawaterIntake;

  model BrushlessPumpDrive "Servo-regulated brushless swashplate pump motor drive"
    RotationalShaft flange "Mechanical shaft output flange";
    input Real omegaCmd "Target swashplate angular speed [rad/s]";
    parameter Real J_motor = 0.004 "Motor rotor inertia [kg*m2]";
    parameter Real Kp_speed = 0.28 "Proportional shaft speed controller gain [N*m*s/rad]";
    parameter Real tau_max = 18.0 "Peak brushless motor torque limit [N*m]";
    Real omega(start = 47.12, fixed = true) "Motor shaft angular speed [rad/s]";
    Real tau_em "Electromagnetic drive torque [N*m]";
    Real elecPowerW "Electrical drive power [W]";
  equation
    omega = der(flange.phi);
    tau_em = max(-tau_max, min(tau_max, Kp_speed * (omegaCmd - omega)));
    J_motor * der(omega) = tau_em + flange.tau;
    elecPowerW = abs(tau_em * omega);
  end BrushlessPumpDrive;

  model SwashplatePump7Piston "Internal 7-piston axial swashplate seawater pump with core thermal balance"
    FluidPort port_in "Ambient seawater suction port";
    FluidPort port_out "Pressurized discharge manifold to siphon nozzle";
    RotationalShaft shaft "Mechanical drive input from brushless motor";

    parameter Integer nPistons = 7 "Axial piston cylinder count";
    parameter Real swashplateTiltRad = 0.28 "Swashplate tilt angle [rad]";
    parameter Real pitchRadius = 0.042 "Piston pitch-circle radius [m]";
    parameter Real pistonArea = 5.5e-4 "Individual piston bore area [m2]";
    parameter Real etaVol = 0.94 "Volumetric efficiency";
    parameter Real rhoSea = 1025.0 "Seawater density [kg/m3]";
    parameter Real J_barrel = 0.004 "Cylinder barrel inertia [kg*m2]";
    parameter Real b_viscous = 0.0022 "Rotary viscous friction [N*m*s/rad]";
    parameter Real T_seaC = 18.0 "Ambient seawater temperature [degC]";
    parameter Real C_pump = 28.0 "Pump core thermal capacitance [J/K]";
    parameter Real G_hull = 12.0 "Mantle-to-seawater thermal conductance [W/K]";

    Real theta(start = 0.0, fixed = true) "Swashplate barrel rotation angle [rad]";
    Real omega(start = 47.12, fixed = true) "Swashplate angular speed [rad/s]";
    Real tempC(start = 23.0, fixed = true) "7-piston pump core temperature [degC]";
    Real strokeAmp "Single-piston axial stroke amplitude [m]";
    Real piston1Disp "Piston 1 axial stroke displacement [m]";
    Real piston2Disp "Piston 2 axial stroke displacement [m]";
    Real piston3Disp "Piston 3 axial stroke displacement [m]";
    Real piston4Disp "Piston 4 axial stroke displacement [m]";
    Real piston5Disp "Piston 5 axial stroke displacement [m]";
    Real piston6Disp "Piston 6 axial stroke displacement [m]";
    Real piston7Disp "Piston 7 axial stroke displacement [m]";
    Real flowRate "Volumetric seawater discharge rate [m3/s]";
    Real flowLpm "Volumetric seawater discharge rate [L/min]";
    Real deltaP "Discharge pressure rise across pump [Pa]";
    Real hydraulicPowerW "Delivered fluid hydraulic power [W]";
    Real heatLossW "Viscous & motor Joule heat dissipation [W]";
  equation
    shaft.phi = theta;
    der(theta) = omega;

    // 7-piston axial swashplate kinematics (2*pi/7 = 0.8975979 rad spacing)
    strokeAmp = pitchRadius * tan(swashplateTiltRad);
    piston1Disp = strokeAmp * sin(theta + 0.0000000);
    piston2Disp = strokeAmp * sin(theta + 0.8975979);
    piston3Disp = strokeAmp * sin(theta + 1.7951958);
    piston4Disp = strokeAmp * sin(theta + 2.6927937);
    piston5Disp = strokeAmp * sin(theta + 3.5903916);
    piston6Disp = strokeAmp * sin(theta + 4.4879895);
    piston7Disp = strokeAmp * sin(theta + 5.3855874);

    // Positive-displacement mass conservation
    flowRate = max(0.0, etaVol * nPistons * pistonArea * (2.0 * strokeAmp) * (omega / (2.0 * 3.14159265)));
    flowLpm = flowRate * 60000.0;
    port_in.m_flow = rhoSea * flowRate;
    port_in.m_flow + port_out.m_flow = 0.0;

    // Hydraulic load torque & thermal core balance
    deltaP = max(0.0, port_out.p - port_in.p);
    hydraulicPowerW = flowRate * deltaP;
    J_barrel * der(omega) = shaft.tau - b_viscous * omega - hydraulicPowerW / max(1.0, omega);

    heatLossW = 42.0 + 0.35 * hydraulicPowerW + 0.0018 * omega * omega;
    C_pump * der(tempC) = heatLossW - G_hull * (tempC - T_seaC);
  end SwashplatePump7Piston;

  model SiphonJetNozzle "Vectored siphon water-jet thruster nozzle (2.68 m/s peak, 6.0 N burst)"
    FluidPort port_in "Pressurized seawater supply from 7-piston pump";
    SurgeFlange flange_hull "Mechanical reaction thrust transmitted to mantle hull";
    input Real depthM "Vehicle operating depth for ambient back-pressure [m]";

    parameter Real nozzleArea = 8.15e-4 "Convergent siphon nozzle exit area [m2]";
    parameter Real Cd_nozzle = 0.96 "Nozzle discharge coefficient";
    parameter Real p_atm = 101325.0 "Sea-level atmospheric pressure [Pa]";
    parameter Real rhoSea = 1025.0 "Ambient seawater density [kg/m3]";
    parameter Real g = 9.81 "Gravitational acceleration [m/s2]";
    parameter Real maxJetVelocity = 2.68 "Peak rated siphon exit velocity [m/s]";
    parameter Real maxThrust = 6.0 "Peak rated siphon burst thrust [N]";

    Real p_amb "Ambient seawater static pressure at nozzle exit [Pa]";
    Real Q_jet "Nozzle volumetric jet discharge [m3/s]";
    Real jetVelocity "Siphon nozzle exit jet velocity [m/s]";
    Real thrust "Water-jet momentum thrust [N]";
    Real jetLoad "Normalized propulsion load [%]";
    Real jetLoadFrac "Normalized propulsion load fraction [0..1]";
  equation
    p_amb = p_atm + rhoSea * g * max(0.0, depthM);
    Q_jet = max(0.0, port_in.m_flow / rhoSea);
    jetVelocity = min(maxJetVelocity, Q_jet / nozzleArea);

    // Bernoulli convergent nozzle pressure drop
    port_in.p - p_amb = 0.5 * rhoSea * (jetVelocity / Cd_nozzle) * (jetVelocity / Cd_nozzle);

    // Momentum jet reaction force applied acausally to hull surge flange
    thrust = min(maxThrust, port_in.m_flow * jetVelocity);
    flange_hull.f = -thrust;
    jetLoadFrac = thrust / maxThrust;
    jetLoad = 100.0 * jetLoadFrac;
  end SiphonJetNozzle;

  model BallastDepthActuator "Hydrostatic variable-buoyancy ballast trim actuator"
    HeaveFlange flange_heave "Vertical ballast force applied to mantle hull";
    input Real depthTarget "Commanded dive depth setpoint [m]";
    parameter Real k_depth = 38.0 "Ballast depth-hold proportional gain [N/m]";
  equation
    flange_heave.f_z = -k_depth * (depthTarget - flange_heave.z);
  end BallastDepthActuator;

  model MantleRigidBody "Coupled 4-DOF ceramic mantle multi-body hull (surge, heave, pitch, roll)"
    SurgeFlange flange_surge "Siphon water-jet axial propulsion flange";
    HeaveFlange flange_heave "Variable-buoyancy ballast vertical flange";
    ArmMountFlange flange_arms "8-arm multi-body reaction coupling flange";

    parameter Real m_hull = 6.2 "Dry + flooded ceramic mantle structural mass [kg]";
    parameter Real m_added_x = 1.6 "Hydrodynamic surge added mass [kg]";
    parameter Real m_added_z = 8.3 "Hydrodynamic heave added mass [kg]";
    parameter Real CdA_surge = 0.00163 "Streamlined surge drag area (6.0 N at 2.68 m/s) [m2]";
    parameter Real rhoSea = 1025.0 "Ambient seawater density [kg/m3]";
    parameter Real c_heave = 36.0 "Vertical hydrodynamic heave damping [N*s/m]";
    parameter Real I_pitch = 0.42 "Mantle pitch inertia [kg*m2]";
    parameter Real k_pitch = 3.2 "Hydrostatic righting pitch stiffness [N*m/rad]";
    parameter Real d_pitch = 1.8 "Hydrodynamic pitch damping [N*m*s/rad]";
    parameter Real I_roll = 0.36 "Mantle roll inertia [kg*m2]";
    parameter Real k_roll = 2.8 "Hydrostatic righting roll stiffness [N*m/rad]";
    parameter Real d_roll = 1.5 "Hydrodynamic roll damping [N*m*s/rad]";

    Real x(start = 0.0, fixed = true) "Surge travel distance [m]";
    Real vx(start = 0.25, fixed = true) "Forward swim velocity [m/s]";
    Real z(start = 4.0, fixed = true) "Subsea operating depth [m]";
    Real vz(start = 0.0, fixed = true) "Vertical dive/ascent velocity [m/s]";
    Real pitch(start = 0.0, fixed = true) "Pitch attitude angle [rad]";
    Real q_pitch(start = 0.0, fixed = true) "Pitch angular rate [rad/s]";
    Real roll(start = 0.0, fixed = true) "Roll attitude angle [rad]";
    Real p_roll(start = 0.0, fixed = true) "Roll angular rate [rad/s]";
    Real pitchDeg "Pitch attitude angle [deg]";
    Real rollDeg "Roll attitude angle [deg]";
  equation
    flange_surge.s = x;
    flange_heave.z = z;
    flange_arms.roll = roll;

    // Coupled surge propulsion vs quadratic hydrodynamic drag
    der(x) = vx;
    (m_hull + m_added_x) * der(vx) = flange_surge.f - 0.5 * rhoSea * CdA_surge * vx * abs(vx);

    // Coupled heave ballast dynamics
    der(z) = vz;
    (m_hull + m_added_z) * der(vz) = flange_heave.f_z - c_heave * vz;

    // Coupled pitch & roll rigid-body dynamics (with siphon pitch moment & arm roll reaction)
    der(pitch) = q_pitch;
    I_pitch * der(q_pitch) = 0.095 * flange_surge.f - 0.14 * vz - k_pitch * pitch - d_pitch * q_pitch;

    der(roll) = p_roll;
    I_roll * der(p_roll) = flange_arms.tau_roll - k_roll * roll - d_roll * p_roll;

    pitchDeg = pitch * 57.2957795;
    rollDeg = roll * 57.2957795;
  end MantleRigidBody;

  model ArticulatedArmBank "8 independent robotic arm chains (202 links, 489 wheels) with autonomous Arm 3 magnetic detach"
    ArmMountFlange flange_mantle "Mechanical roll reaction flange attached to ceramic mantle";
    input Real jetLoadFrac "Normalized siphon burst load fraction [0..1]";
    input Real arm3DetachCmd "Autonomous Arm 3 collar release command (1=detach, 0=dock)";

    parameter Integer nArms = 8 "Independently articulated robotic arm count";
    parameter Integer nSegments = 202 "Total linked arm segments (2*26 + 6*25)";
    parameter Integer nWheels = 489 "Total traction rollers (404 ventral + 85 dorsal)";
    parameter Real tau_arm = 0.32 "Tendon curl actuation lag [s]";
    parameter Real tau_collar = 0.40 "Magnetic collar separation/docking time constant [s]";
    parameter Real detachSpanM = 0.24 "Free-floating Arm 3 sampling separation distance [m]";

    Real arm1Curl(start = 70.0, fixed = true) "Arm 1 curl actuation [%]";
    Real arm2Curl(start = 84.0, fixed = true) "Arm 2 curl actuation [%]";
    Real arm3Curl(start = 87.0, fixed = true) "Arm 3 curl actuation (autonomous specimen arm) [%]";
    Real arm4Curl(start = 76.0, fixed = true) "Arm 4 curl actuation [%]";
    Real arm5Curl(start = 60.0, fixed = true) "Arm 5 curl actuation [%]";
    Real arm6Curl(start = 52.0, fixed = true) "Arm 6 curl actuation [%]";
    Real arm7Curl(start = 57.0, fixed = true) "Arm 7 curl actuation [%]";
    Real arm8Curl(start = 73.0, fixed = true) "Arm 8 curl actuation [%]";
    Real arm3DetachOffset(start = 0.0, fixed = true) "Arm 3 collar separation distance [m]";
    Real arm3Attached "Arm 3 magnetic collar status (1=docked, 0=detached)";
  equation
    arm3Attached = if arm3DetachCmd > 0.5 then 0.0 else 1.0;
    tau_collar * der(arm3DetachOffset) = arm3DetachCmd * detachSpanM - arm3DetachOffset;

    // 8 independent biomimetic arm curl trajectories with jet-burst hydrodynamic tuck
    tau_arm * der(arm1Curl) = (70.0 + 18.0 * sin(1.35 * time + 0.00) - 28.0 * jetLoadFrac) - arm1Curl;
    tau_arm * der(arm2Curl) = (70.0 + 18.0 * sin(1.35 * time + 0.92) - 28.0 * jetLoadFrac) - arm2Curl;
    tau_arm * der(arm3Curl) = (if arm3Attached < 0.5 then 88.0 + 8.0 * sin(2.40 * time)
                               else 70.0 + 18.0 * sin(1.35 * time + 1.84) - 28.0 * jetLoadFrac) - arm3Curl;
    tau_arm * der(arm4Curl) = (70.0 + 18.0 * sin(1.35 * time + 2.76) - 28.0 * jetLoadFrac) - arm4Curl;
    tau_arm * der(arm5Curl) = (70.0 + 18.0 * sin(1.35 * time + 3.68) - 28.0 * jetLoadFrac) - arm5Curl;
    tau_arm * der(arm6Curl) = (70.0 + 18.0 * sin(1.35 * time + 4.60) - 28.0 * jetLoadFrac) - arm6Curl;
    tau_arm * der(arm7Curl) = (70.0 + 18.0 * sin(1.35 * time + 5.52) - 28.0 * jetLoadFrac) - arm7Curl;
    tau_arm * der(arm8Curl) = (70.0 + 18.0 * sin(1.35 * time + 6.44) - 28.0 * jetLoadFrac) - arm8Curl;

    // Asymmetric roll reaction torque when Arm 3 detaches from the port-side collar
    flange_mantle.tau_roll = -(0.22 * sin(0.95 * time) - 0.34 * (1.0 - arm3Attached));
  end ArticulatedArmBank;

  model MissionAutonomyController "25-second 4-phase subsea mission sequencer (Dive, Arm 3 Detach, Jet Burst, Surface)"
    output Real omegaPumpCmd "Commanded 7-piston swashplate speed [rad/s]";
    output Real depthTarget "Commanded mission operating depth [m]";
    output Real arm3DetachCmd "Arm 3 magnetic collar detach trigger (1=detach, 0=dock)";
    output Real missionPhase "Active phase index (0=DIVE, 1=DETACH, 2=JET, 3=SURFACE)";

    parameter Real detachStartTime = 6.0 "Arm 3 magnetic collar release time [s]";
    parameter Real reconnectTime = 12.8 "Arm 3 inductive dock reconnect time [s]";
    parameter Real burstStartTime = 13.0 "Siphon jet-assist burst start time [s]";
    parameter Real burstEndTime = 20.0 "Siphon jet-assist burst end time [s]";
    parameter Real omegaPumpCruise = 47.12 "Cruise pump speed (450 RPM) [rad/s]";
    parameter Real omegaPumpBurst = 164.0 "Burst pump speed (1566 RPM) [rad/s]";
  equation
    omegaPumpCmd = if (time >= burstStartTime) and (time <= burstEndTime)
                   then omegaPumpBurst * (0.96 + 0.04 * sin(6.0 * time))
                   else (if time > burstEndTime then 24.0 else omegaPumpCruise);

    arm3DetachCmd = if (time >= detachStartTime) and (time <= reconnectTime) then 1.0 else 0.0;

    depthTarget = if time < detachStartTime then 4.0 + 34.0 * (time / detachStartTime)
                  else (if time < burstStartTime then 38.0
                  else (if time < burstEndTime then 38.0 - 14.0 * ((time - burstStartTime) / (burstEndTime - burstStartTime))
                  else 24.0 - 20.0 * ((time - burstEndTime) / 5.0)));

    missionPhase = if time < detachStartTime then 0.0
                   else (if time < burstStartTime then 1.0
                   else (if time < burstEndTime then 2.0 else 3.0));
  end MissionAutonomyController;

  // ── System-Level Mechanical Inventory Parameters ─────────────────────────

  parameter Integer nArms = 8 "Independently articulated robotic arms";
  parameter Integer nSegments = 202 "Total linked arm segments (2*26 + 6*25)";
  parameter Integer nWheels = 489 "Ventral (404) + dorsal (85) traction rollers";
  parameter Integer nPistons = 7 "Internal axial swashplate pump cylinders";
  parameter Real maxJetVelocity = 2.68 "Peak siphon water-jet velocity [m/s]";
  parameter Real maxThrust = 6.0 "Peak siphon burst thrust [N]";

  // ── Connected Multi-Body + Fluid Siphon Subsystem Instances ──────────────

  MissionAutonomyController mission
    annotation(Placement(transformation(extent = {{-96, 36}, {-64, 68}})));

  SeawaterIntake intake
    annotation(Placement(transformation(extent = {{-96, -18}, {-68, 10}})));

  BrushlessPumpDrive motor
    annotation(Placement(transformation(extent = {{-44, 36}, {-16, 64}})));

  SwashplatePump7Piston pump
    annotation(
      Placement(transformation(extent = {{-44, -20}, {-12, 12}})),
      CAD(uri = "procedural://pelagos-oc8/pump-core", position = {0, 0.07, 0}, scale = {0.11, 0.12, 0.11})
    );

  SiphonJetNozzle siphon
    annotation(
      Placement(transformation(extent = {{10, -20}, {42, 12}})),
      CAD(uri = "procedural://pelagos-oc8/siphon", position = {0, 0.015, -0.17}, scale = {0.07, 0.07, 0.14})
    );

  BallastDepthActuator ballast
    annotation(Placement(transformation(extent = {{12, 36}, {42, 64}})));

  MantleRigidBody hull
    annotation(
      Placement(transformation(extent = {{64, 4}, {96, 40}})),
      CAD(uri = "procedural://pelagos-oc8/mantle", position = {0, 0.21, 0}, scale = {0.22, 0.28, 0.22})
    );

  ArticulatedArmBank arms
    annotation(
      Placement(transformation(extent = {{64, -58}, {96, -24}})),
      CAD(uri = "procedural://pelagos-oc8/arm-chains", position = {0.33, -0.02, 0.14}, scale = {0.42, 0.08, 0.42})
    );

  // ── Top-Level Telemetry & 3D Field-Simulator Channels ────────────────────

  Real pumpOmega "7-piston swashplate angular speed [rad/s]";
  Real pumpFlowLpm "7-piston seawater flow rate [L/min]";
  Real pumpTempC "7-piston pump core temperature [degC]";
  Real jetVelocity "Siphon exit jet velocity [m/s]";
  Real siphonThrust "Siphon water-jet thrust [N]";
  Real jetLoad "Normalized siphon propulsion load [%]";
  Real surgeVelocity "Pelagos OC-8 forward swim velocity [m/s]";
  Real depthM "Operating depth below sea surface [m]";
  Real pitchDeg "Mantle pitch attitude [deg]";
  Real rollDeg "Mantle roll attitude [deg]";
  Real arm3Attached "Arm 3 magnetic collar state (1=docked, 0=detached)"
    annotation(CAD(uri = "procedural://pelagos-oc8/arm3-collar", position = {0.18, -0.02, 0.18}, scale = {0.06, 0.06, 0.06}));
  Real arm3DetachOffset "Arm 3 free-floating separation distance [m]";

equation
  // Acausal hydraulic seawater loop: SeawaterIntake -> 7-Piston Pump -> Siphon Jet Nozzle
  connect(intake.port_out, pump.port_in)
    annotation(Line(points = {{-68, -4}, {-44, -4}}, color = {6, 182, 212}));
  connect(pump.port_out, siphon.port_in)
    annotation(Line(points = {{-12, -4}, {10, -4}}, color = {2, 132, 199}));

  // Acausal mechanical shaft & multi-body force/torque couplings
  connect(motor.flange, pump.shaft)
    annotation(Line(points = {{-30, 36}, {-30, 12}}, color = {16, 185, 129}));
  connect(siphon.flange_hull, hull.flange_surge)
    annotation(Line(points = {{42, -4}, {54, -4}, {54, 16}, {64, 16}}, color = {249, 115, 22}));
  connect(ballast.flange_heave, hull.flange_heave)
    annotation(Line(points = {{42, 50}, {54, 50}, {54, 30}, {64, 30}}, color = {16, 185, 129}));
  connect(arms.flange_mantle, hull.flange_arms)
    annotation(Line(points = {{80, -24}, {80, 4}}, color = {168, 85, 247}));

  // Closed-loop mission control & ambient depth coupling
  motor.omegaCmd = mission.omegaPumpCmd;
  ballast.depthTarget = mission.depthTarget;
  arms.arm3DetachCmd = mission.arm3DetachCmd;
  arms.jetLoadFrac = siphon.jetLoadFrac;
  intake.depthM = hull.z;
  siphon.depthM = hull.z;

  // Top-level telemetry aliases matching Pelagos OC-8 Field HUD & VR Rotunda channels
  pumpOmega = pump.omega;
  pumpFlowLpm = pump.flowLpm;
  pumpTempC = pump.tempC;
  jetVelocity = siphon.jetVelocity;
  siphonThrust = siphon.thrust;
  jetLoad = siphon.jetLoad;
  surgeVelocity = hull.vx;
  depthM = hull.z;
  pitchDeg = hull.pitchDeg;
  rollDeg = hull.rollDeg;
  arm3Attached = arms.arm3Attached;
  arm3DetachOffset = arms.arm3DetachOffset;

  annotation(experiment(StartTime = 0, StopTime = 25, Interval = 0.1));
end PelagosOC8SubseaOctopus;
`,
  },

  {
    id: "cauer-lowpass",
    title: "Cauer Low-Pass Ladder Filter",
    fqn: "Modelica.Electrical.Analog.Examples.CauerLowPassAnalog",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "electrical",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "5th-order elliptic LC ladder filter with transmission zeros, source/termination resistors, and step-response excitation.",
    nodeCount: 11,
    edgeCount: 14,
    keywords: ["cauer", "elliptic", "filter", "lowpass", "lc", "ladder", "analog", "rf"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <circle cx="34" cy="78" r="14" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.8"/>
      <path d="M27 81 H33 V73 H41" stroke="#2563eb" stroke-width="1.6"/>
      <line x1="34" y1="64" x2="34" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="34" y1="92" x2="34" y2="122" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="34" y1="38" x2="56" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <rect x="56" y="31" width="28" height="14" rx="2" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.7"/>
      <text x="64" y="41" font-size="8.5" font-weight="700" fill="#1e3a8a">R1</text>
      <line x1="84" y1="38" x2="108" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <path d="M108 38 A5 5 0 0 1 118 38 A5 5 0 0 1 128 38 A5 5 0 0 1 138 38" stroke="#1d4ed8" stroke-width="2"/>
      <text x="116" y="28" font-size="8.5" font-weight="600" fill="#475569">L1</text>
      <line x1="138" y1="38" x2="168" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <path d="M168 38 A5 5 0 0 1 178 38 A5 5 0 0 1 188 38 A5 5 0 0 1 198 38" stroke="#1d4ed8" stroke-width="2"/>
      <text x="176" y="28" font-size="8.5" font-weight="600" fill="#475569">L2</text>
      <line x1="198" y1="38" x2="242" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="96" y1="38" x2="96" y2="74" stroke="#2563eb" stroke-width="1.7"/>
      <line x1="87" y1="74" x2="105" y2="74" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="87" y1="81" x2="105" y2="81" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="96" y1="81" x2="96" y2="122" stroke="#2563eb" stroke-width="1.7"/>
      <line x1="153" y1="38" x2="153" y2="74" stroke="#2563eb" stroke-width="1.7"/>
      <line x1="144" y1="74" x2="162" y2="74" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="144" y1="81" x2="162" y2="81" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="153" y1="81" x2="153" y2="122" stroke="#2563eb" stroke-width="1.7"/>
      <line x1="210" y1="38" x2="210" y2="74" stroke="#2563eb" stroke-width="1.7"/>
      <line x1="201" y1="74" x2="219" y2="74" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="201" y1="81" x2="219" y2="81" stroke="#1d4ed8" stroke-width="2.1"/>
      <line x1="210" y1="81" x2="210" y2="122" stroke="#2563eb" stroke-width="1.7"/>
      <rect x="235" y="64" width="14" height="32" rx="2" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.7"/>
      <line x1="242" y1="38" x2="242" y2="64" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="242" y1="96" x2="242" y2="122" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="34" y1="122" x2="242" y2="122" stroke="#2563eb" stroke-width="1.8"/>
      <circle cx="96" cy="38" r="2.6" fill="#2563eb"/><circle cx="153" cy="38" r="2.6" fill="#2563eb"/><circle cx="210" cy="38" r="2.6" fill="#2563eb"/>
      <circle cx="96" cy="122" r="2.6" fill="#2563eb"/><circle cx="153" cy="122" r="2.6" fill="#2563eb"/><circle cx="210" cy="122" r="2.6" fill="#2563eb"/>
    </svg>`,
    suggestedFilename: "CauerLowPassAnalog.mo",
    fallbackCode: `model CauerLowPassAnalog "5th-order elliptic Cauer low-pass LC ladder filter"
  Modelica.Electrical.Analog.Sources.StepVoltage V(V = 1, startTime = 1) annotation(Placement(transformation(extent={{-92,-10},{-72,10}}, rotation=270)));
  Modelica.Electrical.Analog.Basic.Resistor R1(R = 1) annotation(Placement(transformation(extent={{-60,24},{-40,44}})));
  Modelica.Electrical.Analog.Basic.Capacitor C1(C = 1.072) annotation(Placement(transformation(extent={{-42,-10},{-22,10}}, rotation=270)));
  Modelica.Electrical.Analog.Basic.Inductor L1(L = 1.304) annotation(Placement(transformation(extent={{-18,24},{2,44}})));
  Modelica.Electrical.Analog.Basic.Capacitor C3(C = 1.682) annotation(Placement(transformation(extent={{4,-10},{24,10}}, rotation=270)));
  Modelica.Electrical.Analog.Basic.Inductor L2(L = 0.8586) annotation(Placement(transformation(extent={{28,24},{48,44}})));
  Modelica.Electrical.Analog.Basic.Capacitor C5(C = 0.7262) annotation(Placement(transformation(extent={{48,-10},{68,10}}, rotation=270)));
  Modelica.Electrical.Analog.Basic.Resistor R2(R = 1) annotation(Placement(transformation(extent={{74,-10},{94,10}}, rotation=270)));
  Modelica.Electrical.Analog.Basic.Ground G annotation(Placement(transformation(extent={{-10,-56},{10,-36}})));
equation
  connect(V.n, R1.p) annotation(Line(points={{-82,10},{-82,34},{-60,34}}, color={0,0,255}));
  connect(R1.n, L1.p) annotation(Line(points={{-40,34},{-18,34}}, color={0,0,255}));
  connect(R1.n, C1.p) annotation(Line(points={{-40,34},{-32,34},{-32,10}}, color={0,0,255}));
  connect(L1.n, L2.p) annotation(Line(points={{2,34},{28,34}}, color={0,0,255}));
  connect(L1.n, C3.p) annotation(Line(points={{2,34},{14,34},{14,10}}, color={0,0,255}));
  connect(L2.n, C5.p) annotation(Line(points={{48,34},{58,34},{58,10}}, color={0,0,255}));
  connect(L2.n, R2.p) annotation(Line(points={{48,34},{84,34},{84,10}}, color={0,0,255}));
  connect(V.p, G.p) annotation(Line(points={{-82,-10},{-82,-36},{0,-36}}, color={0,0,255}));
  connect(C1.n, G.p) annotation(Line(points={{-32,-10},{-32,-36},{0,-36}}, color={0,0,255}));
  connect(C3.n, G.p) annotation(Line(points={{14,-10},{14,-36},{0,-36}}, color={0,0,255}));
  connect(C5.n, G.p) annotation(Line(points={{58,-10},{58,-36},{0,-36}}, color={0,0,255}));
  connect(R2.n, G.p) annotation(Line(points={{84,-10},{84,-36},{0,-36}}, color={0,0,255}));
  annotation(experiment(StopTime = 60));
end CauerLowPassAnalog;
`,
  },

  {
    id: "spice-active-clamp",
    title: "SPICE NMOS Clamp & Op-Amp Buffer",
    fqn: "SPICE.Examples.ActiveClampStage",
    dialect: "modelica",
    dialectLabel: "SPICE · Modelica",
    category: "electrical",
    packageName: "SPICE-Standard",
    packageVersion: "1.0.0",
    bundledByDefault: false,
    summary:
      "Mixed semiconductor switching stage combining an enhancement-mode NMOS switch, 1N4148 clamping diode, and unity-gain LM741 buffer.",
    nodeCount: 3,
    edgeCount: 3,
    keywords: ["spice", "nmos", "mosfet", "1n4148", "lm741", "opamp", "clamp", "semiconductor"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="34" y="64" width="46" height="44" rx="5" fill="#eff6ff" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="48" y1="74" x2="48" y2="98" stroke="#1e293b" stroke-width="2.2"/>
      <line x1="54" y1="72" x2="54" y2="100" stroke="#1e293b" stroke-width="2" stroke-dasharray="4 2"/>
      <line x1="54" y1="77" x2="70" y2="77" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="54" y1="95" x2="70" y2="95" stroke="#2563eb" stroke-width="1.8"/>
      <text x="38" y="57" font-size="8.5" font-weight="700" fill="#475569">nmos1</text>
      <line x1="80" y1="77" x2="128" y2="77" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="112" y1="77" x2="112" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="112" y1="38" x2="128" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <polygon points="128,28 148,38 128,48" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.8"/>
      <line x1="148" y1="28" x2="148" y2="48" stroke="#1d4ed8" stroke-width="2.4"/>
      <line x1="148" y1="38" x2="168" y2="38" stroke="#2563eb" stroke-width="1.8"/>
      <text x="122" y="21" font-size="8.5" font-weight="700" fill="#475569">1N4148</text>
      <line x1="128" y1="77" x2="178" y2="88" stroke="#2563eb" stroke-width="1.8"/>
      <polygon points="178,56 234,80 178,104" fill="#eff6ff" stroke="#1d4ed8" stroke-width="2"/>
      <text x="184" y="74" font-size="11" font-weight="700" fill="#dc2626">-</text>
      <text x="183" y="92" font-size="10" font-weight="700" fill="#2563eb">+</text>
      <text x="186" y="117" font-size="8.5" font-weight="700" fill="#475569">LM741</text>
      <path d="M234 80 H252 V46 H164 V70 H178" stroke="#2563eb" stroke-width="1.7"/>
      <circle cx="112" cy="77" r="2.8" fill="#2563eb"/><circle cx="244" cy="80" r="2.8" fill="#2563eb"/>
    </svg>`,
    suggestedFilename: "ActiveClampStage.mo",
    fallbackCode: `within SPICE.Examples;

model ActiveClampStage "NMOS switching stage with 1N4148 clamp diode and LM741 buffer"
  SPICE.Semiconductors.MOSFET_NMOS nmos1(Vth = 1.5) annotation(Placement(transformation(extent={{-68,-14},{-42,14}})));
  SPICE.Semiconductors.Diode1N4148 clampDiode annotation(Placement(transformation(extent={{-10,14},{14,34}})));
  SPICE.OpAmps.LM741 bufferAmp annotation(Placement(transformation(extent={{44,-14},{74,14}})));
equation
  nmos1.s.v = 0;
  nmos1.g.v = 3.3 * sin(62.83 * time);
  clampDiode.n.v = 5.0;
  connect(nmos1.d, clampDiode.p) annotation(Line(points={{-42,8},{-24,8},{-24,24},{-10,24}}, color={37,99,235}));
  connect(nmos1.d, bufferAmp.in_p) annotation(Line(points={{-42,8},{44,-6}}, color={37,99,235}));
  connect(bufferAmp.out, bufferAmp.in_n) annotation(Line(points={{74,0},{86,0},{86,26},{32,26},{32,6},{44,6}}, color={37,99,235}));
end ActiveClampStage;
`,
  },

  // ── MECHANICS ───────────────────────────────────────────────────────
  {
    id: "rotational-drivetrain",
    title: "Compliant Rotational Drivetrain",
    fqn: "Modelica.Mechanics.Rotational.Examples.First",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "mechanics",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "Sine-driven motor torque driving primary inertia through an ideal gear stage, torsional spring-damper shaft, and load flywheel.",
    nodeCount: 7,
    edgeCount: 6,
    keywords: ["rotational", "drivetrain", "gearbox", "inertia", "spring", "damper", "torque", "shaft"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="18" y="66" width="24" height="24" rx="3" fill="#e0f2fe" stroke="#0284c7" stroke-width="1.7"/>
      <path d="M22 78 Q26 68 30 78 T38 78" stroke="#0284c7" stroke-width="1.6"/>
      <line x1="42" y1="78" x2="58" y2="78" stroke="#0369a1" stroke-width="1.8"/>
      <circle cx="70" cy="78" r="12" fill="#f1f5f9" stroke="#334155" stroke-width="2"/>
      <path d="M65 73 A7 7 0 0 1 75 73" stroke="#0891b2" stroke-width="1.8"/>
      <text x="58" y="103" font-size="8" font-weight="600" fill="#475569">torque</text>
      <line x1="82" y1="78" x2="98" y2="78" stroke="#475569" stroke-width="2.4"/>
      <rect x="98" y="60" width="24" height="36" rx="2" fill="#cbd5e1" stroke="#334155" stroke-width="2"/>
      <text x="104" y="54" font-size="8.5" font-weight="700" fill="#334155">J1</text>
      <line x1="122" y1="78" x2="140" y2="78" stroke="#475569" stroke-width="2.4"/>
      <circle cx="148" cy="70" r="8" fill="#e2e8f0" stroke="#1e293b" stroke-width="1.9"/>
      <circle cx="148" cy="87" r="10" fill="#e2e8f0" stroke="#1e293b" stroke-width="1.9"/>
      <text x="138" y="110" font-size="8" font-weight="600" fill="#475569">gear</text>
      <line x1="158" y1="78" x2="174" y2="78" stroke="#475569" stroke-width="2.4"/>
      <path d="M174 78 L180 68 L187 88 L194 68 L201 88 L207 78" stroke="#0891b2" stroke-width="2" stroke-linejoin="round"/>
      <text x="176" y="58" font-size="8" font-weight="600" fill="#475569">spring</text>
      <line x1="207" y1="78" x2="226" y2="78" stroke="#475569" stroke-width="2.4"/>
      <rect x="226" y="56" width="28" height="44" rx="2" fill="#cbd5e1" stroke="#334155" stroke-width="2"/>
      <text x="234" y="50" font-size="8.5" font-weight="700" fill="#334155">J2</text>
    </svg>`,
    suggestedFilename: "RotationalDrivetrain.mo",
    fallbackCode: `model RotationalDrivetrain "Compliant rotational drivetrain with gear ratio and load inertia"
  Modelica.Blocks.Sources.Sine sine(amplitude = 10, f = 2) annotation(Placement(transformation(extent={{-90,-10},{-70,10}})));
  Modelica.Mechanics.Rotational.Sources.Torque torque(useSupport = false) annotation(Placement(transformation(extent={{-54,-10},{-34,10}})));
  Modelica.Mechanics.Rotational.Components.Inertia inertia1(J = 0.1) annotation(Placement(transformation(extent={{-18,-10},{2,10}})));
  Modelica.Mechanics.Rotational.Components.IdealGear gear(ratio = 2, useSupport = false) annotation(Placement(transformation(extent={{18,-10},{38,10}})));
  Modelica.Mechanics.Rotational.Components.SpringDamper shaft(c = 1e4, d = 12) annotation(Placement(transformation(extent={{52,-10},{72,10}})));
  Modelica.Mechanics.Rotational.Components.Inertia load(J = 0.4) annotation(Placement(transformation(extent={{86,-10},{106,10}})));
equation
  connect(sine.y, torque.tau) annotation(Line(points={{-69,0},{-56,0}}, color={0,0,127}));
  connect(torque.flange, inertia1.flange_a) annotation(Line(points={{-34,0},{-18,0}}, color={0,0,0}));
  connect(inertia1.flange_b, gear.flange_a) annotation(Line(points={{2,0},{18,0}}, color={0,0,0}));
  connect(gear.flange_b, shaft.flange_a) annotation(Line(points={{38,0},{52,0}}, color={0,0,0}));
  connect(shaft.flange_b, load.flange_a) annotation(Line(points={{72,0},{86,0}}, color={0,0,0}));
  annotation(experiment(StopTime = 3.0));
end RotationalDrivetrain;
`,
  },

  {
    id: "translational-oscillator",
    title: "Translational Mass-Spring-Damper",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "mechanics",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "1D translational vibration benchmark with fixed ground anchor, parallel spring-damper suspension, sliding mass, and step force.",
    nodeCount: 5,
    edgeCount: 5,
    keywords: ["mass", "spring", "damper", "oscillator", "translational", "vibration", "suspension"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <line x1="34" y1="46" x2="34" y2="110" stroke="#1e293b" stroke-width="3"/>
      <line x1="34" y1="54" x2="22" y2="64" stroke="#64748b" stroke-width="1.8"/>
      <line x1="34" y1="70" x2="22" y2="80" stroke="#64748b" stroke-width="1.8"/>
      <line x1="34" y1="86" x2="22" y2="96" stroke="#64748b" stroke-width="1.8"/>
      <line x1="34" y1="102" x2="22" y2="112" stroke="#64748b" stroke-width="1.8"/>
      <line x1="34" y1="78" x2="64" y2="78" stroke="#0f766e" stroke-width="2"/>
      <line x1="64" y1="56" x2="64" y2="100" stroke="#0f766e" stroke-width="2"/>
      <path d="M64 56 H80 L86 46 L94 66 L102 46 L110 66 L118 46 L124 56 H144" stroke="#0891b2" stroke-width="2" stroke-linejoin="round"/>
      <line x1="64" y1="100" x2="92" y2="100" stroke="#0f766e" stroke-width="2"/>
      <path d="M92 91 H112 V109 H92" stroke="#1e293b" stroke-width="2"/>
      <line x1="104" y1="94" x2="104" y2="106" stroke="#0891b2" stroke-width="2.4"/>
      <line x1="104" y1="100" x2="144" y2="100" stroke="#0f766e" stroke-width="2"/>
      <line x1="144" y1="56" x2="144" y2="100" stroke="#0f766e" stroke-width="2"/>
      <line x1="144" y1="78" x2="168" y2="78" stroke="#0f766e" stroke-width="2"/>
      <rect x="168" y="54" width="52" height="48" rx="4" fill="#ccfbf1" stroke="#0f766e" stroke-width="2.1"/>
      <text x="181" y="82" font-size="10.5" font-weight="700" fill="#134e4a">m = 2kg</text>
      <path d="M254 78 H224" stroke="#dc2626" stroke-width="2.2"/>
      <polygon points="222,78 231,73 231,83" fill="#dc2626"/>
      <text x="234" y="68" font-size="9" font-weight="700" fill="#dc2626">F(t)</text>
    </svg>`,
    suggestedFilename: "MassSpringDamper.mo",
    fallbackCode: `model MassSpringDamper "Translational mass-spring-damper oscillator under step excitation"
  Modelica.Mechanics.Translational.Components.Fixed fixed annotation(Placement(transformation(extent={{-84,-10},{-64,10}})));
  Modelica.Mechanics.Translational.Components.SpringDamper suspension(c = 250, d = 8, s_rel0 = 0) annotation(Placement(transformation(extent={{-36,-10},{-16,10}})));
  Modelica.Mechanics.Translational.Components.Mass mass(m = 2.0, s(start = 0.0, fixed = true), v(start = 0.0, fixed = true)) annotation(Placement(transformation(extent={{16,-10},{36,10}})));
  Modelica.Blocks.Sources.Step forceStep(height = 25, startTime = 0.2) annotation(Placement(transformation(extent={{86,-10},{66,10}})));
  Modelica.Mechanics.Translational.Sources.Force force(useSupport = false) annotation(Placement(transformation(extent={{60,-10},{40,10}})));
equation
  connect(fixed.flange, suspension.flange_a) annotation(Line(points={{-64,0},{-36,0}}, color={0,127,0}));
  connect(suspension.flange_b, mass.flange_a) annotation(Line(points={{-16,0},{16,0}}, color={0,127,0}));
  connect(forceStep.y, force.f) annotation(Line(points={{65,0},{62,0}}, color={0,0,127}));
  connect(force.flange, mass.flange_b) annotation(Line(points={{40,0},{36,0}}, color={0,127,0}));
  annotation(experiment(StopTime = 4.0));
end MassSpringDamper;
`,
  },

  // ── CONTROL ─────────────────────────────────────────────────────────
  {
    id: "pid-speed-controller",
    title: "PID Closed-Loop Speed Control",
    fqn: "Modelica.Blocks.Examples.PID_Controller",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "control",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "Anti-windup LimPID controller regulating a rotational drive with kinematic profile setpoint, load torque disturbance, and speed feedback.",
    nodeCount: 7,
    edgeCount: 8,
    keywords: ["pid", "limpid", "controller", "feedback", "servo", "blocks", "speed", "anti-windup"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="18" y="56" width="32" height="28" rx="3" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.8"/>
      <path d="M23 77 L30 64 H45" stroke="#6d28d9" stroke-width="1.8"/>
      <text x="20" y="49" font-size="8" font-weight="600" fill="#475569">ref</text>
      <line x1="50" y1="70" x2="78" y2="70" stroke="#1e3a8a" stroke-width="1.8"/>
      <rect x="78" y="52" width="46" height="36" rx="4" fill="#eff6ff" stroke="#1d4ed8" stroke-width="2"/>
      <text x="86" y="74" font-size="10.5" font-weight="700" fill="#1e3a8a">LimPID</text>
      <line x1="124" y1="70" x2="150" y2="70" stroke="#1e3a8a" stroke-width="1.8"/>
      <circle cx="162" cy="70" r="12" fill="#f1f5f9" stroke="#334155" stroke-width="1.9"/>
      <text x="157" y="74" font-size="10" font-weight="700" fill="#334155">τ</text>
      <line x1="174" y1="70" x2="196" y2="70" stroke="#334155" stroke-width="2.2"/>
      <rect x="196" y="54" width="26" height="32" rx="2" fill="#cbd5e1" stroke="#334155" stroke-width="1.9"/>
      <text x="204" y="48" font-size="8.5" font-weight="700" fill="#334155">J</text>
      <line x1="222" y1="70" x2="244" y2="70" stroke="#334155" stroke-width="2.2"/>
      <circle cx="254" cy="70" r="10" fill="#e0f2fe" stroke="#0284c7" stroke-width="1.8"/>
      <text x="250" y="73" font-size="8.5" font-weight="700" fill="#0369a1">ω</text>
      <path d="M254 80 V120 H101 V88" stroke="#1e3a8a" stroke-width="1.7" stroke-dasharray="4 2"/>
      <polygon points="101,88 97,95 105,95" fill="#1e3a8a"/>
    </svg>`,
    suggestedFilename: "PID_Controller.mo",
    fallbackCode: `model PID_Controller "Closed-loop anti-windup LimPID rotational speed controller"
  Modelica.Blocks.Sources.Step setpoint(height = 100, startTime = 0.1) annotation(Placement(transformation(extent={{-90,10},{-70,30}})));
  Modelica.Blocks.Continuous.LimPID pid(
    controllerType = Modelica.Blocks.Types.SimpleController.PID,
    k = 2.0,
    Ti = 0.1,
    Td = 0.01,
    yMax = 12
  ) annotation(Placement(transformation(extent={{-42,10},{-18,34}})));
  Modelica.Mechanics.Rotational.Sources.Torque drive(useSupport = false) annotation(Placement(transformation(extent={{8,12},{28,32}})));
  Modelica.Mechanics.Rotational.Components.Inertia rotor(J = 0.05) annotation(Placement(transformation(extent={{44,12},{64,32}})));
  Modelica.Mechanics.Rotational.Sensors.SpeedSensor speedSensor annotation(Placement(transformation(extent={{78,12},{98,32}})));
equation
  connect(setpoint.y, pid.u_s) annotation(Line(points={{-69,20},{-44,22}}, color={0,0,127}));
  connect(pid.y, drive.tau) annotation(Line(points={{-17,22},{6,22}}, color={0,0,127}));
  connect(drive.flange, rotor.flange_a) annotation(Line(points={{28,22},{44,22}}, color={0,0,0}));
  connect(rotor.flange_b, speedSensor.flange) annotation(Line(points={{64,22},{78,22}}, color={0,0,0}));
  connect(speedSensor.w, pid.u_m) annotation(Line(points={{88,11},{88,-24},{-30,-24},{-30,8}}, color={0,0,127}));
  annotation(experiment(StopTime = 2.5));
end PID_Controller;
`,
  },

  {
    id: "cascade-servo-loop",
    title: "Cascade PI Transfer-Function Loop",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "control",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "Classical block-diagram control loop with step command, error junction, PI compensator, second-order plant transfer function, and unity feedback.",
    nodeCount: 4,
    edgeCount: 5,
    keywords: ["transfer", "function", "pi", "feedback", "block", "bode", "step", "control"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="20" y="58" width="32" height="28" rx="3" fill="#eff6ff" stroke="#2563eb" stroke-width="1.8"/>
      <path d="M25 79 H34 V65 H46" stroke="#2563eb" stroke-width="1.8"/>
      <line x1="52" y1="72" x2="78" y2="72" stroke="#1e3a8a" stroke-width="1.8"/>
      <circle cx="88" cy="72" r="10" fill="#f8fafc" stroke="#1e3a8a" stroke-width="1.8"/>
      <text x="81" y="75" font-size="10" font-weight="700" fill="#1e3a8a">+</text>
      <text x="89" y="81" font-size="10" font-weight="700" fill="#dc2626">-</text>
      <line x1="98" y1="72" x2="122" y2="72" stroke="#1e3a8a" stroke-width="1.8"/>
      <rect x="122" y="54" width="44" height="36" rx="4" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.9"/>
      <text x="135" y="76" font-size="11" font-weight="700" fill="#1e3a8a">PI(s)</text>
      <line x1="166" y1="72" x2="192" y2="72" stroke="#1e3a8a" stroke-width="1.8"/>
      <rect x="192" y="52" width="60" height="40" rx="4" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.9"/>
      <text x="202" y="69" font-size="9.5" font-weight="700" fill="#4c1d95">1 / (s²+2s+1)</text>
      <line x1="198" y1="74" x2="246" y2="74" stroke="#6d28d9" stroke-width="1.1"/>
      <text x="210" y="86" font-size="8.5" fill="#4c1d95">Plant</text>
      <path d="M252 72 H264 V120 H88 V82" stroke="#1e3a8a" stroke-width="1.8"/>
      <polygon points="88,82 84,89 92,89" fill="#1e3a8a"/>
    </svg>`,
    suggestedFilename: "ServoControlLoop.mo",
    fallbackCode: `model ServoControlLoop "Unity-feedback PI control of a second-order linear plant"
  Modelica.Blocks.Sources.Step command(height = 1.0, startTime = 0.2) annotation(Placement(transformation(extent={{-88,0},{-68,20}})));
  Modelica.Blocks.Math.Feedback errorSum annotation(Placement(transformation(extent={{-46,0},{-26,20}})));
  Modelica.Blocks.Continuous.PI controller(k = 3.5, T = 0.6) annotation(Placement(transformation(extent={{-8,0},{14,22}})));
  Modelica.Blocks.Continuous.TransferFunction plant(b = {1}, a = {0.25, 0.8, 1}) annotation(Placement(transformation(extent={{38,-2},{68,24}})));
equation
  connect(command.y, errorSum.u1) annotation(Line(points={{-67,10},{-44,10}}, color={0,0,127}));
  connect(errorSum.y, controller.u) annotation(Line(points={{-27,10},{-10,11}}, color={0,0,127}));
  connect(controller.y, plant.u) annotation(Line(points={{15,11},{36,11}}, color={0,0,127}));
  connect(plant.y, errorSum.u2) annotation(Line(points={{70,11},{84,11},{84,-28},{-36,-28},{-36,2}}, color={0,0,127}));
  annotation(experiment(StopTime = 6.0));
end ServoControlLoop;
`,
  },

  // ── FLUIDS & THERMAL ────────────────────────────────────────────────
  {
    id: "two-masses-thermal",
    title: "Two-Mass Thermal Conduction",
    fqn: "Modelica.Thermal.HeatTransfer.Examples.TwoMasses",
    dialect: "modelica",
    dialectLabel: "Modelica",
    category: "fluids-thermal",
    packageName: "Modelica",
    packageVersion: "4.1.0",
    bundledByDefault: true,
    summary:
      "Transient thermal equilibration between high-temperature and low-temperature heat capacitors linked across a calibrated thermal conductor.",
    nodeCount: 5,
    edgeCount: 4,
    keywords: ["thermal", "heat", "conduction", "temperature", "capacitor", "sensor", "equilibration"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="34" y="54" width="48" height="44" rx="5" fill="#fee2e2" stroke="#dc2626" stroke-width="2"/>
      <text x="43" y="74" font-size="9.5" font-weight="700" fill="#991b1b">mass1</text>
      <text x="41" y="88" font-size="8.5" fill="#b91c1c">373.15 K</text>
      <line x1="82" y1="76" x2="114" y2="76" stroke="#dc2626" stroke-width="2.2"/>
      <rect x="114" y="62" width="52" height="28" rx="3" fill="#ffedd5" stroke="#ea580c" stroke-width="2"/>
      <path d="M122 76 H158 M148 70 L158 76 L148 82" stroke="#ea580c" stroke-width="1.8"/>
      <text x="116" y="54" font-size="8.5" font-weight="600" fill="#9a3412">conduction</text>
      <line x1="166" y1="76" x2="198" y2="76" stroke="#dc2626" stroke-width="2.2"/>
      <rect x="198" y="54" width="48" height="44" rx="5" fill="#dbeafe" stroke="#2563eb" stroke-width="2"/>
      <text x="207" y="74" font-size="9.5" font-weight="700" fill="#1e3a8a">mass2</text>
      <text x="205" y="88" font-size="8.5" fill="#1d4ed8">273.15 K</text>
      <line x1="58" y1="98" x2="58" y2="124" stroke="#dc2626" stroke-width="1.6"/>
      <circle cx="58" cy="132" r="8" fill="#fef2f2" stroke="#dc2626" stroke-width="1.6"/>
      <text x="53" y="135" font-size="8" font-weight="700" fill="#991b1b">T1</text>
      <line x1="222" y1="98" x2="222" y2="124" stroke="#2563eb" stroke-width="1.6"/>
      <circle cx="222" cy="132" r="8" fill="#eff6ff" stroke="#2563eb" stroke-width="1.6"/>
      <text x="217" y="135" font-size="8" font-weight="700" fill="#1e3a8a">T2</text>
    </svg>`,
    suggestedFilename: "TwoMasses.mo",
    fallbackCode: `model TwoMasses "Simple transient heat conduction between two thermal masses"
  Modelica.Thermal.HeatTransfer.Components.HeatCapacitor mass1(C = 15, T(start = 373.15, fixed = true)) annotation(Placement(transformation(extent={{-64,-10},{-44,10}})));
  Modelica.Thermal.HeatTransfer.Components.ThermalConductor conduction(G = 10) annotation(Placement(transformation(extent={{-10,-10},{10,10}})));
  Modelica.Thermal.HeatTransfer.Components.HeatCapacitor mass2(C = 15, T(start = 273.15, fixed = true)) annotation(Placement(transformation(extent={{44,-10},{64,10}})));
  Modelica.Thermal.HeatTransfer.Sensors.TemperatureSensor Tsensor1 annotation(Placement(transformation(extent={{-64,-48},{-44,-28}})));
  Modelica.Thermal.HeatTransfer.Sensors.TemperatureSensor Tsensor2 annotation(Placement(transformation(extent={{44,-48},{64,-28}})));
equation
  connect(mass1.port, conduction.port_a) annotation(Line(points={{-54,-10},{-54,0},{-10,0}}, color={191,0,0}));
  connect(conduction.port_b, mass2.port) annotation(Line(points={{10,0},{54,0},{54,-10}}, color={191,0,0}));
  connect(mass1.port, Tsensor1.port) annotation(Line(points={{-54,-10},{-54,-38}}, color={191,0,0}));
  connect(mass2.port, Tsensor2.port) annotation(Line(points={{54,-10},{54,-38}}, color={191,0,0}));
  annotation(experiment(StopTime = 5.0));
end TwoMasses;
`,
  },

  {
    id: "buildings-hydronic-loop",
    title: "Hydronic HVAC Heating Loop",
    fqn: "Buildings.Examples.HydronicHeatingLoop",
    dialect: "modelica",
    dialectLabel: "Buildings · Modelica",
    category: "fluids-thermal",
    packageName: "Buildings",
    packageVersion: "11.0.0",
    bundledByDefault: false,
    summary:
      "Closed hydronic HVAC loop from LBNL Buildings featuring a flow-controlled circulation pump, equal-percentage valve, and zone mixing volume.",
    nodeCount: 3,
    edgeCount: 3,
    keywords: ["buildings", "hvac", "hydronic", "pump", "valve", "mixing", "fluid", "district"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <path d="M48 54 H216 V86 M236 96 H256 V128 H28 V54 H48" stroke="#0284c7" stroke-width="2.2"/>
      <circle cx="66" cy="54" r="16" fill="#e0f2fe" stroke="#0369a1" stroke-width="2"/>
      <polygon points="60,44 76,54 60,64" fill="#0284c7"/>
      <text x="52" y="31" font-size="8.5" font-weight="700" fill="#0369a1">pump</text>
      <polygon points="126,43 142,54 126,65" fill="#bae6fd" stroke="#0f172a" stroke-width="1.7"/>
      <polygon points="158,43 142,54 158,65" fill="#bae6fd" stroke="#0f172a" stroke-width="1.7"/>
      <line x1="142" y1="54" x2="142" y2="36" stroke="#0f172a" stroke-width="1.8"/>
      <path d="M133 36 A9 7 0 0 1 151 36 Z" fill="#94a3b8" stroke="#0f172a" stroke-width="1.5"/>
      <text x="130" y="24" font-size="8.5" font-weight="700" fill="#0369a1">valve</text>
      <rect x="196" y="72" width="40" height="42" rx="4" fill="#e0f2fe" stroke="#0369a1" stroke-width="2"/>
      <path d="M198 92 Q207 88 216 92 T234 92 V112 H198 Z" fill="#38bdf8" opacity="0.45"/>
      <text x="194" y="65" font-size="8.5" font-weight="700" fill="#0369a1">zoneTank</text>
    </svg>`,
    suggestedFilename: "HydronicHeatingLoop.mo",
    fallbackCode: `within Buildings.Examples;

model HydronicHeatingLoop "Closed hydronic circulation loop with pump, modulating valve & thermal zone volume"
  Buildings.Fluid.Movers.FlowControlled_m_flow pump(m_flow_nominal = 1.2) annotation(Placement(transformation(extent={{-75,15},{-51,39}})));
  Buildings.Fluid.Actuators.TwoWayEqualPercentage valve(kFixed = 0.6) annotation(Placement(transformation(extent={{-12,15},{12,39}})));
  Buildings.Fluid.MixingVolumes.MixingVolume zoneTank(V = 2.5, T_start = 294.15) annotation(Placement(transformation(extent={{52,-12},{80,18}})));
equation
  pump.port_a.p = 101325;
  connect(pump.port_b, valve.port_a) annotation(Line(points={{-51,27},{-12,27}}, color={2,132,199}));
  connect(valve.port_b, zoneTank.port_a) annotation(Line(points={{12,27},{52,27},{52,3}}, color={2,132,199}));
  connect(zoneTank.port_b, pump.port_a) annotation(Line(points={{80,3},{92,3},{92,-30},{-88,-30},{-88,27},{-75,27}}, color={2,132,199}));
end HydronicHeatingLoop;
`,
  },

  {
    id: "epanet-municipal-loop",
    title: "EPANET Municipal Water Network",
    dialect: "epanet",
    dialectLabel: "EPANET",
    category: "fluids-thermal",
    packageName: "EPANET-Benchmark-Networks",
    packageVersion: "2.2.0",
    bundledByDefault: false,
    summary:
      "Pressurized municipal water distribution network with clearwell reservoir, booster pump station, elevated storage tank, and looped demand nodes.",
    nodeCount: 6,
    edgeCount: 6,
    keywords: ["epanet", "water", "hydraulic", "pipe", "reservoir", "tank", "pump", "municipal"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="18" y="64" width="28" height="24" rx="2" fill="#bae6fd" stroke="#0369a1" stroke-width="1.9"/>
      <text x="16" y="57" font-size="8" font-weight="700" fill="#0369a1">Res-1</text>
      <line x1="46" y1="76" x2="80" y2="76" stroke="#0284c7" stroke-width="2.2"/>
      <circle cx="92" cy="76" r="11" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.9"/>
      <polygon points="88,70 99,76 88,82" fill="#0284c7"/>
      <line x1="103" y1="76" x2="142" y2="76" stroke="#0284c7" stroke-width="2.2"/>
      <line x1="142" y1="76" x2="142" y2="38" stroke="#0284c7" stroke-width="2.2"/>
      <rect x="128" y="18" width="28" height="20" rx="3" fill="#e0f2fe" stroke="#0369a1" stroke-width="1.9"/>
      <text x="160" y="31" font-size="8" font-weight="700" fill="#0369a1">Tank-T1</text>
      <path d="M142 76 L192 48 L244 76 L192 108 Z" stroke="#0284c7" stroke-width="2.1" fill="none"/>
      <circle cx="142" cy="76" r="5" fill="#0284c7"/><circle cx="192" cy="48" r="5" fill="#0284c7"/>
      <circle cx="244" cy="76" r="5" fill="#0284c7"/><circle cx="192" cy="108" r="5" fill="#0284c7"/>
      <text x="184" y="40" font-size="8" font-weight="600" fill="#475569">J2</text>
      <text x="248" y="79" font-size="8" font-weight="600" fill="#475569">J3</text>
      <text x="184" y="124" font-size="8" font-weight="600" fill="#475569">J4</text>
    </svg>`,
    suggestedFilename: "MunicipalLoop.inp",
    fallbackCode: `[TITLE]
EPANET Municipal Looped Water Distribution Benchmark

[JUNCTIONS]
;ID      Elev    Demand
 J1      110     0
 J2      125     45
 J3      120     65
 J4      118     50

[RESERVOIRS]
;ID      Head
 R1      105

[TANKS]
;ID      Elevation  InitLevel  MinLevel  MaxLevel  Diameter  MinVol
 T1      145        4.0        1.0       8.0       15.0      0

[PIPES]
;ID      Node1   Node2   Length  Diameter  Roughness  MinorLoss  Status
 P1      J1      T1      350     300       120        0          Open
 P2      J1      J2      600     250       115        0          Open
 P3      J2      J3      500     200       115        0          Open
 P4      J1      J4      550     250       115        0          Open
 P5      J4      J3      480     200       115        0          Open

[PUMPS]
;ID      Node1   Node2   Parameters
 PMP1    R1      J1      POWER 55

[TIMES]
 Duration 24:00
 Hydraulic Timestep 1:00

[END]
`,
  },

  // ── POWER GRIDS ─────────────────────────────────────────────────────
  {
    id: "ieee-13-bus-feeder",
    title: "IEEE 13-Node Distribution Feeder",
    dialect: "opendss",
    dialectLabel: "OpenDSS",
    category: "power-grids",
    packageName: "IEEE-Test-Feeders",
    packageVersion: "1.0.0",
    bundledByDefault: false,
    summary:
      "Unbalanced 4.16 kV IEEE benchmark distribution feeder with substation regulator, inline step-down transformer, shunt capacitor bank, and spot loads.",
    nodeCount: 7,
    edgeCount: 6,
    keywords: ["ieee", "13-bus", "opendss", "feeder", "distribution", "grid", "unbalanced", "4.16kv"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <circle cx="32" cy="42" r="12" fill="#fef3c7" stroke="#d97706" stroke-width="2"/>
      <path d="M26 42 Q29 35 32 42 T38 42" stroke="#b45309" stroke-width="1.7"/>
      <text x="16" y="24" font-size="8" font-weight="700" fill="#92400e">Sub 650</text>
      <line x1="44" y1="42" x2="126" y2="42" stroke="#d97706" stroke-width="2.4"/>
      <line x1="126" y1="24" x2="126" y2="128" stroke="#1e293b" stroke-width="3.2"/>
      <text x="132" y="30" font-size="8.5" font-weight="700" fill="#334155">Bus 632</text>
      <line x1="126" y1="58" x2="178" y2="58" stroke="#0284c7" stroke-width="2"/>
      <circle cx="186" cy="58" r="8" fill="none" stroke="#0284c7" stroke-width="1.9"/>
      <circle cx="196" cy="58" r="8" fill="none" stroke="#0284c7" stroke-width="1.9"/>
      <line x1="204" y1="58" x2="246" y2="58" stroke="#0284c7" stroke-width="2"/>
      <text x="176" y="44" font-size="8" font-weight="600" fill="#0369a1">XFM-1 (634)</text>
      <line x1="126" y1="98" x2="232" y2="98" stroke="#d97706" stroke-width="2.2"/>
      <line x1="232" y1="84" x2="232" y2="128" stroke="#1e293b" stroke-width="3.2"/>
      <text x="206" y="80" font-size="8.5" font-weight="700" fill="#334155">Bus 671</text>
      <line x1="68" y1="98" x2="126" y2="98" stroke="#059669" stroke-width="2"/>
      <polygon points="56,92 68,98 56,104" fill="#10b981"/>
      <text x="34" y="116" font-size="8" font-weight="600" fill="#065f46">Cap 675</text>
    </svg>`,
    suggestedFilename: "IEEE13Node.dss",
    fallbackCode: `Clear
New Circuit.IEEE13Nodeckt basekv=115 pu=1.0001 phases=3 bus1=SourceBus Angle=30

New Transformer.Sub Phases=3 Windings=2 XHL=8
~ wdg=1 bus=SourceBus conn=delta kv=115 kva=5000
~ wdg=2 bus=650 conn=wye kv=4.16 kva=5000

New Line.650632 Phases=3 Bus1=650.1.2.3 Bus2=632.1.2.3 Length=2000 units=ft r1=0.186 x1=0.501
New Transformer.XFM1 Phases=3 Windings=2 XHL=2
~ wdg=1 bus=632 conn=wye kv=4.16 kva=500
~ wdg=2 bus=634 conn=wye kv=0.48 kva=500

New Line.632671 Phases=3 Bus1=632.1.2.3 Bus2=671.1.2.3 Length=2000 units=ft r1=0.186 x1=0.501
New Load.671 Bus1=671.1.2.3 Phases=3 Conn=Delta Model=1 kV=4.16 kW=1155 kvar=660
New Load.634 Bus1=634.1.2.3 Phases=3 Conn=Wye Model=1 kV=0.48 kW=400 kvar=290
New Capacitor.Cap675 Bus1=671 phases=3 kVAR=600 kV=4.16

Set Voltagebases=[115, 4.16, 0.48]
Calcvoltagebases
Solve
`,
  },

  {
    id: "psse-smib-stability",
    title: "WECC Generator Transient Stability",
    dialect: "psse",
    dialectLabel: "PSS/E RAW",
    category: "power-grids",
    packageName: "PSSE-Standard-Dynamics",
    packageVersion: "1.0.0",
    bundledByDefault: false,
    summary:
      "Single-machine infinite-bus (SMIB) 230 kV transmission corridor benchmark for GENROU rotor-angle swing and step-up transformer analysis.",
    nodeCount: 4,
    edgeCount: 4,
    keywords: ["psse", "wecc", "genrou", "synchronous", "generator", "transmission", "230kv", "stability"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <circle cx="42" cy="78" r="18" fill="#fef3c7" stroke="#d97706" stroke-width="2.1"/>
      <path d="M32 78 Q37 66 42 78 T52 78" stroke="#b45309" stroke-width="2"/>
      <text x="22" y="52" font-size="8.5" font-weight="700" fill="#92400e">GENROU</text>
      <line x1="60" y1="78" x2="90" y2="78" stroke="#334155" stroke-width="2.2"/>
      <line x1="90" y1="54" x2="90" y2="102" stroke="#0f172a" stroke-width="3.2"/>
      <line x1="90" y1="78" x2="112" y2="78" stroke="#334155" stroke-width="2"/>
      <circle cx="122" cy="78" r="10" fill="none" stroke="#2563eb" stroke-width="2"/>
      <circle cx="135" cy="78" r="10" fill="none" stroke="#2563eb" stroke-width="2"/>
      <line x1="145" y1="78" x2="166" y2="78" stroke="#334155" stroke-width="2"/>
      <line x1="166" y1="50" x2="166" y2="106" stroke="#0f172a" stroke-width="3.2"/>
      <path d="M166 64 H228 M166 92 H228" stroke="#0284c7" stroke-width="2.2"/>
      <text x="174" y="46" font-size="8" font-weight="600" fill="#0369a1">2x 230 kV</text>
      <line x1="228" y1="50" x2="228" y2="106" stroke="#0f172a" stroke-width="3.2"/>
      <circle cx="252" cy="78" r="12" fill="#e0f2fe" stroke="#0284c7" stroke-width="2"/>
      <line x1="228" y1="78" x2="240" y2="78" stroke="#334155" stroke-width="2"/>
      <text x="234" y="118" font-size="8" font-weight="700" fill="#0369a1">Inf Bus</text>
    </svg>`,
    suggestedFilename: "WECC_SMIB.raw",
    fallbackCode: `0, 100.00, 33, 0, 1, 60.00     / WECC SMIB 230kV Benchmark
     1,'GEN_BUS     ',  20.0000,2,   1,   1,   1,1.03000,   4.2000
     2,'HV_SEND     ', 230.0000,1,   1,   1,   1,1.01800,   2.1000
     3,'INF_BUS     ', 230.0000,3,   1,   1,   1,1.00000,   0.0000
0 / END OF BUS DATA, BEGIN LOAD DATA
     2,'1 ',1,   1,   1,    120.000,     35.000,      0.000,      0.000,      0.000,      0.000,   1,1,0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
     1,'1 ',   450.000,   110.000,   300.000,  -150.000,1.03000,     0,   555.000, 0.00000, 0.20000, 0.0,0.0,1.0,1, 100.0,   500.0,    50.0,1,1.0
     3,'1 ',  -328.000,   -65.000,  9999.000, -9999.000,1.00000,     0,  9999.000, 0.00000, 0.00010, 0.0,0.0,1.0,1, 100.0,  9999.0, -9999.0,1,1.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
     2,     3,'1 ', 0.00500, 0.05500, 0.08000,   600.00,   600.00,   650.00, 0.0,0.0,0.0,0.0,1,1,   0.0,1,1.0
     2,     3,'2 ', 0.00500, 0.05500, 0.08000,   600.00,   600.00,   650.00, 0.0,0.0,0.0,0.0,1,1,   0.0,1,1.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
     1,     2,     0,'1 ',1,1,1, 0.0, 0.0,2,'STEPUP      ',1,   1,1.0
 0.00150, 0.08500,   100.00
1.00000,  20.000,   0.000,   600.00,   600.00,   650.00, 0,      0, 1.10000, 0.90000, 1.10000, 0.90000,  33, 0, 0.0, 0.0
1.00000, 230.000
0 / END OF TRANSFORMER DATA
Q
`,
  },

  // ── ROBOTICS & CAD ──────────────────────────────────────────────────
  {
    id: "planar-double-pendulum",
    title: "Planar Double Pendulum",
    fqn: "PlanarMechanics.Examples.DoublePendulum",
    dialect: "modelica",
    dialectLabel: "PlanarMechanics",
    category: "robotics-cad",
    packageName: "PlanarMechanics",
    packageVersion: "1.6.1",
    bundledByDefault: false,
    summary:
      "Coupled 2-DOF planar kinematic chain composed of fixed ground frame, two revolute pin joints, and two cylindrical rigid-body links.",
    nodeCount: 5,
    edgeCount: 4,
    keywords: ["planar", "pendulum", "multibody", "revolute", "joint", "kinematics", "link"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <line x1="22" y1="88" x2="48" y2="88" stroke="#1e293b" stroke-width="2.6"/>
      <line x1="26" y1="88" x2="20" y2="98" stroke="#64748b" stroke-width="1.6"/>
      <line x1="35" y1="88" x2="29" y2="98" stroke="#64748b" stroke-width="1.6"/>
      <line x1="44" y1="88" x2="38" y2="98" stroke="#64748b" stroke-width="1.6"/>
      <line x1="35" y1="88" x2="35" y2="74" stroke="#2563eb" stroke-width="2.2"/>
      <line x1="35" y1="74" x2="66" y2="74" stroke="#2563eb" stroke-width="2.2"/>
      <circle cx="78" cy="74" r="11" fill="#e0f2fe" stroke="#0369a1" stroke-width="2"/>
      <circle cx="78" cy="74" r="3.5" fill="#2563eb"/>
      <text x="67" y="56" font-size="8.5" font-weight="700" fill="#475569">rev1</text>
      <line x1="89" y1="74" x2="108" y2="74" stroke="#2563eb" stroke-width="2.2"/>
      <rect x="108" y="65" width="44" height="18" rx="9" fill="#dbeafe" stroke="#1e3a8a" stroke-width="2"/>
      <text x="118" y="57" font-size="8.5" font-weight="700" fill="#1e3a8a">link1</text>
      <line x1="152" y1="74" x2="174" y2="74" stroke="#2563eb" stroke-width="2.2"/>
      <circle cx="186" cy="74" r="11" fill="#e0f2fe" stroke="#0369a1" stroke-width="2"/>
      <circle cx="186" cy="74" r="3.5" fill="#2563eb"/>
      <text x="175" y="56" font-size="8.5" font-weight="700" fill="#475569">rev2</text>
      <line x1="197" y1="74" x2="216" y2="74" stroke="#2563eb" stroke-width="2.2"/>
      <rect x="216" y="65" width="44" height="18" rx="9" fill="#dbeafe" stroke="#1e3a8a" stroke-width="2"/>
      <text x="226" y="57" font-size="8.5" font-weight="700" fill="#1e3a8a">link2</text>
    </svg>`,
    suggestedFilename: "DoublePendulum.mo",
    fallbackCode: `within PlanarMechanics.Examples;

model DoublePendulum "Coupled two-link planar pendulum under gravity"
  PlanarMechanics.Parts.Fixed fixed(r = {0, 0}) annotation(Placement(transformation(extent={{-90,-10},{-70,10}})));
  PlanarMechanics.Joints.Revolute rev1(phi(start = 0.6)) annotation(Placement(transformation(extent={{-46,-10},{-26,10}})));
  PlanarMechanics.Parts.BodyCylinder link1(m = 1.2, length = 0.5) annotation(Placement(transformation(extent={{-4,-10},{20,10}})));
  PlanarMechanics.Joints.Revolute rev2(phi(start = -0.4)) annotation(Placement(transformation(extent={{42,-10},{62,10}})));
  PlanarMechanics.Parts.BodyCylinder link2(m = 0.8, length = 0.4) annotation(Placement(transformation(extent={{82,-10},{106,10}})));
equation
  connect(fixed.frame_b, rev1.frame_a) annotation(Line(points={{-70,0},{-46,0}}, color={37,99,235}));
  connect(rev1.frame_b, link1.frame_a) annotation(Line(points={{-26,0},{-4,0}}, color={37,99,235}));
  connect(link1.frame_b, rev2.frame_a) annotation(Line(points={{20,0},{42,0}}, color={37,99,235}));
  connect(rev2.frame_b, link2.frame_a) annotation(Line(points={{62,0},{82,0}}, color={37,99,235}));
end DoublePendulum;
`,
  },

  {
    id: "ur5-manipulator-urdf",
    title: "UR5 6-DOF Collaborative Robot",
    dialect: "urdf",
    dialectLabel: "URDF",
    category: "robotics-cad",
    packageName: "Standard-Robots",
    packageVersion: "1.0.0",
    bundledByDefault: false,
    summary:
      "Serial articulated manipulator kinematic tree defining base, shoulder, upper-arm, forearm, and wrist revolute joints with inertial properties.",
    nodeCount: 5,
    edgeCount: 4,
    keywords: ["urdf", "robot", "ur5", "manipulator", "articulated", "kinematics", "6dof", "arm"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="26" y="108" width="44" height="16" rx="3" fill="#cbd5e1" stroke="#334155" stroke-width="2"/>
      <line x1="48" y1="108" x2="48" y2="82" stroke="#475569" stroke-width="5" stroke-linecap="round"/>
      <circle cx="48" cy="82" r="9" fill="#dbeafe" stroke="#1d4ed8" stroke-width="2"/>
      <line x1="48" y1="82" x2="112" y2="42" stroke="#2563eb" stroke-width="6" stroke-linecap="round"/>
      <circle cx="112" cy="42" r="9" fill="#dbeafe" stroke="#1d4ed8" stroke-width="2"/>
      <line x1="112" y1="42" x2="188" y2="56" stroke="#0891b2" stroke-width="5" stroke-linecap="round"/>
      <circle cx="188" cy="56" r="8" fill="#e0f2fe" stroke="#0369a1" stroke-width="2"/>
      <line x1="188" y1="56" x2="232" y2="84" stroke="#0284c7" stroke-width="4" stroke-linecap="round"/>
      <path d="M232 84 L248 76 M232 84 L246 96" stroke="#1e293b" stroke-width="2.4" stroke-linecap="round"/>
      <text x="64" y="100" font-size="8.5" font-weight="600" fill="#475569">shoulder</text>
      <text x="134" y="34" font-size="8.5" font-weight="600" fill="#475569">elbow</text>
      <text x="206" y="50" font-size="8.5" font-weight="600" fill="#475569">wrist</text>
    </svg>`,
    suggestedFilename: "ur5_arm.urdf",
    fallbackCode: `<?xml version="1.0"?>
<robot name="ur5_collaborative_arm">
  <link name="base_link">
    <visual><geometry><cylinder length="0.08" radius="0.075"/></geometry></visual>
    <inertial><mass value="4.0"/><inertia ixx="0.0044" ixy="0" ixz="0" iyy="0.0044" iyz="0" izz="0.0072"/></inertial>
  </link>
  <link name="shoulder_link">
    <visual><geometry><cylinder length="0.14" radius="0.06"/></geometry></visual>
    <inertial><mass value="3.7"/><inertia ixx="0.0102" ixy="0" ixz="0" iyy="0.0102" iyz="0" izz="0.0066"/></inertial>
  </link>
  <link name="upper_arm_link">
    <visual><geometry><cylinder length="0.425" radius="0.05"/></geometry></visual>
    <inertial><mass value="8.39"/><inertia ixx="0.1338" ixy="0" ixz="0" iyy="0.1338" iyz="0" izz="0.0151"/></inertial>
  </link>
  <link name="forearm_link">
    <visual><geometry><cylinder length="0.392" radius="0.04"/></geometry></visual>
    <inertial><mass value="2.27"/><inertia ixx="0.0312" ixy="0" ixz="0" iyy="0.0312" iyz="0" izz="0.0040"/></inertial>
  </link>
  <link name="wrist_link">
    <visual><geometry><sphere radius="0.04"/></geometry></visual>
    <inertial><mass value="1.22"/><inertia ixx="0.0025" ixy="0" ixz="0" iyy="0.0025" iyz="0" izz="0.0022"/></inertial>
  </link>

  <joint name="shoulder_pan_joint" type="revolute">
    <parent link="base_link"/><child link="shoulder_link"/>
    <origin xyz="0 0 0.089" rpy="0 0 0"/><axis xyz="0 0 1"/>
    <limit lower="-6.28" upper="6.28" effort="150" velocity="3.15"/>
  </joint>
  <joint name="shoulder_lift_joint" type="revolute">
    <parent link="shoulder_link"/><child link="upper_arm_link"/>
    <origin xyz="0 0.135 0" rpy="0 1.5708 0"/><axis xyz="0 1 0"/>
    <limit lower="-6.28" upper="6.28" effort="150" velocity="3.15"/>
  </joint>
  <joint name="elbow_joint" type="revolute">
    <parent link="upper_arm_link"/><child link="forearm_link"/>
    <origin xyz="0 -0.119 0.425" rpy="0 0 0"/><axis xyz="0 1 0"/>
    <limit lower="-3.14" upper="3.14" effort="150" velocity="3.15"/>
  </joint>
  <joint name="wrist_1_joint" type="revolute">
    <parent link="forearm_link"/><child link="wrist_link"/>
    <origin xyz="0 0 0.392" rpy="0 1.5708 0"/><axis xyz="0 1 0"/>
    <limit lower="-6.28" upper="6.28" effort="28" velocity="3.2"/>
  </joint>
</robot>
`,
  },

  // ── SYSTEMS & ARCHITECTURE ──────────────────────────────────────────
  {
    id: "sysml2-ev-architecture",
    title: "SysML v2 Electric Vehicle Powertrain",
    dialect: "sysml2",
    dialectLabel: "SysML v2",
    category: "systems",
    packageName: "SysML",
    packageVersion: "2.0.0",
    bundledByDefault: true,
    summary:
      "Internal Block Diagram (IBD) architecture connecting HV BatteryPack, SiC Inverter, TractionMotor, Gearbox, and VehicleControlUnit.",
    nodeCount: 5,
    edgeCount: 5,
    keywords: ["sysml", "sysml2", "architecture", "ev", "vehicle", "battery", "inverter", "mbse", "ibd"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="12" y="14" width="256" height="128" rx="6" fill="none" stroke="#94a3b8" stroke-width="1.3" stroke-dasharray="5 3"/>
      <text x="20" y="27" font-size="8.5" font-weight="700" fill="#64748b">«part def» ElectricPowertrain</text>
      <rect x="24" y="46" width="60" height="36" rx="4" fill="#eff6ff" stroke="#2563eb" stroke-width="1.8"/>
      <text x="31" y="62" font-size="8" font-weight="600" fill="#64748b">«part»</text>
      <text x="31" y="74" font-size="9" font-weight="700" fill="#1e3a8a">battery</text>
      <rect x="112" y="46" width="60" height="36" rx="4" fill="#eff6ff" stroke="#2563eb" stroke-width="1.8"/>
      <text x="119" y="62" font-size="8" font-weight="600" fill="#64748b">«part»</text>
      <text x="119" y="74" font-size="9" font-weight="700" fill="#1e3a8a">inverter</text>
      <rect x="198" y="46" width="58" height="36" rx="4" fill="#ecfeff" stroke="#0891b2" stroke-width="1.8"/>
      <text x="205" y="62" font-size="8" font-weight="600" fill="#64748b">«part»</text>
      <text x="205" y="74" font-size="9" font-weight="700" fill="#155e75">motor</text>
      <rect x="68" y="98" width="68" height="32" rx="4" fill="#f5f3ff" stroke="#7c3aed" stroke-width="1.7"/>
      <text x="80" y="118" font-size="9" font-weight="700" fill="#5b21b6">vcuCtrl</text>
      <rect x="196" y="98" width="60" height="32" rx="4" fill="#f1f5f9" stroke="#475569" stroke-width="1.7"/>
      <text x="206" y="118" font-size="9" font-weight="700" fill="#334155">axleDrive</text>
      <line x1="84" y1="64" x2="112" y2="64" stroke="#2563eb" stroke-width="1.9"/>
      <line x1="172" y1="64" x2="198" y2="64" stroke="#2563eb" stroke-width="1.9"/>
      <line x1="227" y1="82" x2="227" y2="98" stroke="#0891b2" stroke-width="1.9"/>
      <path d="M102 98 V90 H142 V82" stroke="#7c3aed" stroke-width="1.6" stroke-dasharray="3 2"/>
    </svg>`,
    suggestedFilename: "ElectricPowertrain.sysml",
    fallbackCode: `package ElectricVehicleArchitecture {
  port def DcPowerPort {
    attribute voltage_V : Real;
    attribute current_A : Real;
  }

  port def AcPhasePort {
    attribute torqueCmd_Nm : Real;
  }

  port def MechanicalShaftPort {
    attribute torque_Nm : Real;
    attribute speed_rpm : Real;
  }

  part def BatteryPack {
    attribute capacity_kWh : Real = 82.0;
    out port dcOut : DcPowerPort;
  }

  part def SiCInverter {
    attribute efficiency : Real = 0.985;
    in port dcIn : DcPowerPort;
    out port acOut : AcPhasePort;
  }

  part def TractionMotor {
    attribute peakPower_kW : Real = 220.0;
    in port phaseIn : AcPhasePort;
    out port shaftOut : MechanicalShaftPort;
  }

  part def ReductionGearbox {
    attribute ratio : Real = 9.05;
    in port shaftIn : MechanicalShaftPort;
  }

  part def ElectricPowertrain {
    part battery : BatteryPack;
    part inverter : SiCInverter;
    part motor : TractionMotor;
    part gearbox : ReductionGearbox;

    connect battery.dcOut to inverter.dcIn;
    connect inverter.acOut to motor.phaseIn;
    connect motor.shaftOut to gearbox.shaftIn;
  }
}
`,
  },

  {
    id: "autosar-cruise-swc",
    title: "AUTOSAR Adaptive Cruise SWC",
    fqn: "AUTOSAR.ApplicationSwComponentType",
    dialect: "modelica",
    dialectLabel: "AUTOSAR · Modelica",
    category: "systems",
    packageName: "AUTOSAR-Metamodels",
    packageVersion: "4.4.0",
    bundledByDefault: false,
    summary:
      "AUTOSAR Atomic Application Software Component architecture wiring radar speed receiver ports into longitudinal torque-request provider ports.",
    nodeCount: 3,
    edgeCount: 2,
    keywords: ["autosar", "swc", "automotive", "ecu", "cruise", "torque", "port", "software"],
    diagramSvg: `<svg ${DIAG_ATTRS}>
      <rect x="20" y="60" width="48" height="36" rx="4" fill="#eff6ff" stroke="#2563eb" stroke-width="1.8"/>
      <text x="27" y="81" font-size="8.5" font-weight="700" fill="#1e3a8a">RadarSpd</text>
      <line x1="68" y1="78" x2="98" y2="78" stroke="#2563eb" stroke-width="1.9"/>
      <rect x="98" y="44" width="88" height="68" rx="6" fill="#f5f3ff" stroke="#6d28d9" stroke-width="2"/>
      <text x="116" y="64" font-size="8" font-weight="600" fill="#6d28d9">«ApplicationSWC»</text>
      <text x="110" y="82" font-size="9.5" font-weight="700" fill="#3b0764">CruiseControl</text>
      <rect x="93" y="73" width="10" height="10" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.6"/>
      <rect x="181" y="73" width="10" height="10" fill="#ede9fe" stroke="#6d28d9" stroke-width="1.6"/>
      <line x1="191" y1="78" x2="216" y2="78" stroke="#6d28d9" stroke-width="1.9"/>
      <rect x="216" y="60" width="46" height="36" rx="4" fill="#ecfeff" stroke="#0891b2" stroke-width="1.8"/>
      <text x="223" y="81" font-size="8.5" font-weight="700" fill="#155e75">TrqAct</text>
    </svg>`,
    suggestedFilename: "CruiseSwcDemo.mo",
    fallbackCode: `model CruiseSwcDemo "AUTOSAR longitudinal cruise software component harness"
  Modelica.Blocks.Sources.Ramp speedRamp(height = 18, duration = 4, startTime = 0.5) annotation(Placement(transformation(extent={{-82,-10},{-62,10}})));
  AUTOSAR.ApplicationSwComponentType cruiseSwc annotation(Placement(transformation(extent={{-14,-14},{16,14}})));
equation
  connect(speedRamp.y, cruiseSwc.RPort_VehicleSpeed) annotation(Line(points={{-61,0},{-14,0}}, color={0,0,127}));
  annotation(experiment(StopTime = 6.0));
end CruiseSwcDemo;
`,
  },
];

export function inferModelDomain(fqn: string, dialect = "modelica"): Exclude<EngineeringDomainId, "all"> {
  const lower = `${fqn} ${dialect}`.toLowerCase();
  if (lower.includes("sysml") || lower.includes("autosar") || lower.includes("owl") || lower.includes("ssp")) {
    return "systems";
  }
  if (lower.includes("opendss") || lower.includes("psse") || lower.includes("pscad") || lower.includes("ieee")) {
    return "power-grids";
  }
  if (lower.includes("urdf") || lower.includes("planar") || lower.includes("multibody") || lower.includes("step")) {
    return "robotics-cad";
  }
  if (
    lower.includes("fluid") ||
    lower.includes("thermal") ||
    lower.includes("heat") ||
    lower.includes("building") ||
    lower.includes("epanet") ||
    lower.includes("swmm")
  ) {
    return "fluids-thermal";
  }
  if (lower.includes("block") || lower.includes("control") || lower.includes("pid") || lower.includes("stategraph")) {
    return "control";
  }
  if (lower.includes("mechanic") || lower.includes("rotational") || lower.includes("translational")) {
    return "mechanics";
  }
  return "electrical";
}

export function buildEquationFallbackPreviewSvg(title: string, subtitle: string, isDark: boolean): string {
  const safeTitle = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 28);
  const safeSub = subtitle.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 38);
  const bg = isDark ? "#0f172a" : "#f8fafc";
  const box = isDark ? "#1e293b" : "#ffffff";
  const border = isDark ? "#334155" : "#cbd5e1";
  const text = isDark ? "#e2e8f0" : "#1e293b";
  const muted = isDark ? "#94a3b8" : "#64748b";
  const accent = isDark ? "#60a5fa" : "#2563eb";
  return `<svg ${DIAG_ATTRS}>
    <rect x="0" y="0" width="280" height="156" fill="${bg}"/>
    <rect x="36" y="28" width="208" height="100" rx="8" fill="${box}" stroke="${border}" stroke-width="1.5"/>
    <path d="M54 54 H116 M54 74 H178 M54 94 H146" stroke="${border}" stroke-width="2" stroke-linecap="round"/>
    <text x="196" y="64" font-size="16" font-weight="700" fill="${accent}" font-family="Georgia,serif" font-style="italic">∂x/∂t</text>
    <text x="54" y="114" font-size="10" font-weight="700" fill="${text}" font-family="Inter,sans-serif">${safeTitle}</text>
    <text x="140" y="18" text-anchor="middle" font-size="8.5" font-weight="600" fill="${muted}" font-family="Inter,sans-serif">${safeSub}</text>
  </svg>`;
}
