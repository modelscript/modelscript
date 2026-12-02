// SPDX-License-Identifier: AGPL-3.0-or-later

model PacejkaTire
  "Pacejka Magic Formula (MF-5.2/6.1) Tire Model with Load Sensitivity, Combined Slip, and Lateral Relaxation"

  // Operating point / excitation parameters (can be swept or overridden)
  parameter Real kappa_cmd = 0.08 "Commanded longitudinal slip ratio [-]";
  parameter Real alpha_cmd = 0.06 "Steady-state lateral slip angle [rad]";
  parameter Real Fz_cmd = 4500.0 "Normal tire load [N]";
  parameter Real gamma_cmd = 0.02 "Wheel camber angle [rad]";
  parameter Real vx_ref = 20.0 "Rolling longitudinal velocity [m/s]";
  parameter Real mu_road = 1.0 "Road surface friction scaling factor [-]";

  // Nominal load and relaxation length
  parameter Real Fz0 = 4000.0 "Nominal vertical tire load [N]";
  parameter Real sigma_y = 0.35 "Lateral tire relaxation length [m]";

  // MF-5.2 Longitudinal coefficients
  parameter Real PCX1 = 1.65 "Shape factor Cfx";
  parameter Real PDX1 = 1.05 "Longitudinal friction mux at Fznom";
  parameter Real PDX2 = -0.12 "Variation of friction mux with load";
  parameter Real PEX1 = 0.35 "Longitudinal curvature Efx at Fznom";
  parameter Real PEX2 = -0.08 "Variation of curvature Efx with load";
  parameter Real PEX3 = 0.02 "Variation of curvature Efx with load squared";
  parameter Real PEX4 = 0.0 "Factor in curvature Efx while driving";
  parameter Real PKX1 = 21.5 "Longitudinal slip stiffness Kfx/Fz at Fznom";
  parameter Real PKX2 = -0.5 "Variation of slip stiffness Kfx/Fz with load";
  parameter Real PKX3 = 0.10 "Exponent in slip stiffness Kfx/Fz with load";
  parameter Real PHX1 = 0.001 "Horizontal shift Shx at Fznom";
  parameter Real PHX2 = -0.0005 "Variation of shift Shx with load";
  parameter Real PVX1 = 0.01 "Vertical shift Svx/Fz at Fznom";
  parameter Real PVX2 = 0.005 "Variation of shift Svx/Fz with load";

  // MF-5.2 Lateral coefficients
  parameter Real PCY1 = 1.35 "Shape factor Cfy";
  parameter Real PDY1 = 0.98 "Lateral friction muy at Fznom";
  parameter Real PDY2 = -0.14 "Variation of friction muy with load";
  parameter Real PDY3 = 0.45 "Variation of friction muy with squared camber";
  parameter Real PEY1 = -0.45 "Lateral curvature Efy at Fznom";
  parameter Real PEY2 = -0.12 "Variation of curvature Efy with load";
  parameter Real PEY3 = 0.05 "Zero order camber dependency of curvature Efy";
  parameter Real PEY4 = -1.2 "Variation of curvature Efy with camber";
  parameter Real PKY1 = 18.0 "Maximum value of stiffness Kfy/Fznom";
  parameter Real PKY2 = 1.85 "Load at which Kfy reaches maximum value";
  parameter Real PKY3 = 0.35 "Variation of Kfy/Fznom with camber";
  parameter Real PHY1 = 0.002 "Horizontal shift Shy at Fznom";
  parameter Real PHY2 = -0.001 "Variation of shift Shy with load";
  parameter Real PHY3 = 0.04 "Variation of shift Shy with camber";
  parameter Real PVY1 = 0.015 "Vertical shift Svy/Fz at Fznom";
  parameter Real PVY2 = -0.008 "Variation of shift Svy/Fz with load";
  parameter Real PVY3 = 0.12 "Variation of shift Svy/Fz with camber";
  parameter Real PVY4 = 0.05 "Variation of shift Svy/Fz with camber and load";

  // MF-5.2 Combined-slip cosine weighting coefficients
  parameter Real RBX1 = 12.5 "Slope factor for combined slip Fx reduction";
  parameter Real RBX2 = 10.0 "Variation of slope Fx reduction with kappa";
  parameter Real RCX1 = 1.05 "Shape factor for combined slip Fx reduction";
  parameter Real RBY1 = 11.0 "Slope factor for combined slip Fy reduction";
  parameter Real RBY2 = 8.5 "Variation of slope Fy reduction with alpha";
  parameter Real RBY3 = 0.01 "Shift term for alpha in slope Fy reduction";
  parameter Real RCY1 = 1.02 "Shape factor for combined slip Fy reduction";

  // Dynamic relaxation state
  Real alpha_dyn(start = 0.0) "Dynamic delayed lateral slip angle [rad]";

  // Intermediate Magic Formula variables
  Real Fz_eff "Effective vertical load [N]";
  Real dfz "Normalized vertical load increment [-]";
  Real tau_alpha "Lateral relaxation time constant [s]";
  Real mu_x "Load-sensitive longitudinal friction coefficient [-]";
  Real mu_y "Load-sensitive lateral friction coefficient [-]";

  Real SHx "Longitudinal horizontal shift [-]";
  Real SVx "Longitudinal vertical shift [N]";
  Real kappa_x "Shifted longitudinal slip [-]";
  Real Cx "Longitudinal shape factor [-]";
  Real Dx "Longitudinal peak factor [N]";
  Real Ex "Longitudinal curvature factor [-]";
  Real Kxk "Longitudinal slip stiffness [N]";
  Real Bx "Longitudinal stiffness factor [-]";
  Real Fx_pure "Pure longitudinal tire force [N]";

  Real SHy "Lateral horizontal shift [rad]";
  Real SVy "Lateral vertical shift [N]";
  Real alpha_y "Shifted lateral slip angle [rad]";
  Real Cy "Lateral shape factor [-]";
  Real Dy "Lateral peak factor [N]";
  Real Ey "Lateral curvature factor [-]";
  Real Kya "Cornering stiffness [N/rad]";
  Real By "Lateral stiffness factor [-]";
  Real Fy_pure "Pure lateral tire force [N]";

  Real Bxa "Combined-slip Fx slope factor [-]";
  Real Gxa "Combined-slip Fx cosine weighting factor [-]";
  Real Byk "Combined-slip Fy slope factor [-]";
  Real Gyk "Combined-slip Fy cosine weighting factor [-]";

  output Real Fx "Combined longitudinal tire force [N]";
  output Real Fy "Combined lateral tire force [N]";
  output Real F_res "Resultant horizontal tire force [N]";

equation
  // Effective load and normalized load increment
  Fz_eff = max(Fz_cmd, 50.0);
  dfz = (Fz_eff - Fz0) / Fz0;

  // First-order lateral relaxation length ODE
  tau_alpha = sigma_y / max(abs(vx_ref), 1.0);
  tau_alpha * der(alpha_dyn) + alpha_dyn = alpha_cmd;

  // Load-sensitive friction coefficients
  mu_x = max(0.05, (PDX1 + PDX2 * dfz) * mu_road);
  mu_y = max(0.05, (PDY1 + PDY2 * dfz) * (1.0 - PDY3 * gamma_cmd * gamma_cmd) * mu_road);

  // Pure longitudinal force Fx0 (MF-5.2)
  SHx = PHX1 + PHX2 * dfz;
  SVx = Fz_eff * (PVX1 + PVX2 * dfz);
  kappa_x = kappa_cmd + SHx;
  Cx = PCX1;
  Dx = mu_x * Fz_eff;
  Ex = min(0.99, (PEX1 + PEX2 * dfz + PEX3 * dfz * dfz) * (1.0 - PEX4 * (if kappa_x >= 0.0 then 1.0 else -1.0)));
  Kxk = Fz_eff * (PKX1 + PKX2 * dfz) * exp(PKX3 * dfz);
  Bx = Kxk / (Cx * Dx + 1.0e-6);
  Fx_pure = Dx * sin(Cx * atan(Bx * kappa_x - Ex * (Bx * kappa_x - atan(Bx * kappa_x)))) + SVx;

  // Pure lateral force Fy0 (MF-5.2)
  SHy = PHY1 + PHY2 * dfz + PHY3 * gamma_cmd;
  SVy = Fz_eff * (PVY1 + PVY2 * dfz + (PVY3 + PVY4 * dfz) * gamma_cmd);
  alpha_y = alpha_dyn + SHy;
  Cy = PCY1;
  Dy = mu_y * Fz_eff;
  Ey = min(0.99, (PEY1 + PEY2 * dfz) * (1.0 - (PEY3 + PEY4 * gamma_cmd) * (if alpha_y >= 0.0 then 1.0 else -1.0)));
  Kya = PKY1 * Fz0 * sin(2.0 * atan(Fz_eff / (PKY2 * Fz0))) * (1.0 - PKY3 * abs(gamma_cmd));
  By = Kya / (Cy * Dy + 1.0e-6);
  Fy_pure = Dy * sin(Cy * atan(By * alpha_y - Ey * (By * alpha_y - atan(By * alpha_y)))) + SVy;

  // Combined-slip cosine weighting factors
  Bxa = RBX1 * cos(atan(RBX2 * kappa_cmd));
  Gxa = cos(RCX1 * atan(Bxa * alpha_dyn));
  Byk = RBY1 * cos(atan(RBY2 * (alpha_dyn - RBY3)));
  Gyk = cos(RCY1 * atan(Byk * kappa_cmd));

  // Combined tire forces
  Fx = Gxa * Fx_pure;
  Fy = Gyk * Fy_pure;
  F_res = sqrt(Fx * Fx + Fy * Fy);

  annotation(experiment(StartTime = 0.0, StopTime = 2.0, Interval = 0.01));
end PacejkaTire;
