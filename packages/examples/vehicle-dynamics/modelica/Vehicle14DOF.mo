// SPDX-License-Identifier: AGPL-3.0-or-later

model Vehicle14DOF
  "14-DOF Full Vehicle Model: 6-DOF Sprung Mass, 4 Unsprung Wheel Vertical DOFs, 4 Wheel Spins, ARB, and Asymmetric Damping"

  // Sprung & unsprung inertial / geometric parameters
  parameter Real ms = 1580.0 "Sprung mass [kg]";
  parameter Real mu_w = 45.0 "Unsprung mass per corner [kg]";
  parameter Real Ix = 620.0 "Sprung roll inertia [kg.m2]";
  parameter Real Iy = 2450.0 "Sprung pitch inertia [kg.m2]";
  parameter Real Iz = 3150.0 "Sprung yaw inertia [kg.m2]";
  parameter Real lf = 1.28 "CG to front axle [m]";
  parameter Real lr = 1.48 "CG to rear axle [m]";
  parameter Real tf = 1.60 "Front track width [m]";
  parameter Real tr = 1.60 "Rear track width [m]";
  parameter Real h_cg = 0.54 "Sprung CG height above ground [m]";
  parameter Real g = 9.81 "Gravitational acceleration [m/s2]";
  parameter Real mu_road = 0.90 "Road-tire friction coefficient [-]";

  // Suspension stiffness, asymmetric damping, anti-roll bars, and tire vertical stiffness
  parameter Real k_sf = 42000.0 "Front suspension spring stiffness [N/m]";
  parameter Real k_sr = 46000.0 "Rear suspension spring stiffness [N/m]";
  parameter Real c_comp = 2600.0 "Compression damping coefficient [N.s/m]";
  parameter Real c_reb = 4400.0 "Rebound damping coefficient [N.s/m]";
  parameter Real k_arb_f = 32000.0 "Front anti-roll bar roll stiffness [N.m/rad]";
  parameter Real k_arb_r = 12000.0 "Rear anti-roll bar roll stiffness [N.m/rad]";
  parameter Real k_tire = 210000.0 "Vertical tire stiffness [N/m]";
  parameter Real c_tire = 350.0 "Vertical tire damping [N.s/m]";

  // Wheel spin & Pacejka horizontal tire parameters
  parameter Real Rw = 0.33 "Effective wheel radius [m]";
  parameter Real Iw = 1.35 "Wheel spin inertia [kg.m2]";
  parameter Real b_w = 0.08 "Wheel bearing damping [N.m.s/rad]";
  parameter Real rho_air = 1.225 "Air density [kg/m3]";
  parameter Real CdA = 0.62 "Aerodynamic drag area [m2]";
  parameter Real Bx = 16.0 "Longitudinal stiffness factor [-]";
  parameter Real Cx = 1.60 "Longitudinal shape factor [-]";
  parameter Real Ex = 0.35 "Longitudinal curvature factor [-]";
  parameter Real By_f = 11.0 "Front lateral stiffness factor [-]";
  parameter Real By_r = 14.5 "Rear lateral stiffness factor [-]";
  parameter Real Cy = 1.38 "Lateral shape factor [-]";
  parameter Real Ey = -0.35 "Lateral curvature factor [-]";
  parameter Real Fz0 = 4500.0 "Nominal vertical load per tire [N]";
  parameter Real dfz_mu = -0.10 "Load-sensitivity friction slope [-]";

  // Excitation parameters
  parameter Real vx0 = 22.0 "Initial longitudinal velocity [m/s]";
  parameter Real delta_amp = 0.045 "Steering angle amplitude [rad]";
  parameter Real steer_freq = 0.7 "Sine-with-dwell frequency [Hz]";
  parameter Real steer_mode = 0.0 "0=step, 1=FMVSS126 sine-with-dwell, 2=ISO3888-2 DLC";
  parameter Real t_steer_start = 0.5 "Steering maneuver start time [s]";
  parameter Real T_drive_cmd = 120.0 "Nominal drive torque [N.m]";
  parameter Real speed_hold_gain = 180.0 "Cruise speed-hold gain [N.m/(m/s)]";
  parameter Real road_bump_amp = 0.0 "Optional sinusoidal road bump amplitude [m]";

  // 6-DOF Sprung Mass States (velocities + vertical/roll/pitch displacements)
  Real vx(start = 22.0) "Longitudinal velocity [m/s]";
  Real vy(start = 0.0) "Lateral velocity [m/s]";
  Real r(start = 0.0) "Yaw rate [rad/s]";
  Real zs(start = 0.0) "Sprung heave displacement from static equilibrium [m]";
  Real vzs(start = 0.0) "Sprung heave velocity [m/s]";
  Real phi(start = 0.0) "Sprung roll angle [rad]";
  Real p(start = 0.0) "Sprung roll rate [rad/s]";
  Real theta(start = 0.0) "Sprung pitch angle [rad]";
  Real q(start = 0.0) "Sprung pitch rate [rad/s]";

  // 4 Unsprung Vertical DOFs
  Real zu_fl(start = 0.0) "Front-left unsprung vertical displacement [m]";
  Real vzu_fl(start = 0.0) "Front-left unsprung vertical velocity [m/s]";
  Real zu_fr(start = 0.0) "Front-right unsprung vertical displacement [m]";
  Real vzu_fr(start = 0.0) "Front-right unsprung vertical velocity [m/s]";
  Real zu_rl(start = 0.0) "Rear-left unsprung vertical displacement [m]";
  Real vzu_rl(start = 0.0) "Rear-left unsprung vertical velocity [m/s]";
  Real zu_rr(start = 0.0) "Rear-right unsprung vertical displacement [m]";
  Real vzu_rr(start = 0.0) "Rear-right unsprung vertical velocity [m/s]";

  // 4 Wheel Spin DOFs
  Real omega_fl(start = 66.6666667) "Front-left wheel spin [rad/s]";
  Real omega_fr(start = 66.6666667) "Front-right wheel spin [rad/s]";
  Real omega_rl(start = 66.6666667) "Rear-left wheel spin [rad/s]";
  Real omega_rr(start = 66.6666667) "Rear-right wheel spin [rad/s]";

  // Global planar pose
  Real psi(start = 0.0) "Global yaw heading [rad]";
  Real X(start = 0.0) "Global X position [m]";
  Real Y(start = 0.0) "Global Y position [m]";

  // Algebraic suspension & tire variables
  Real L; Real m_total; Real delta; Real delta_step; Real delta_swd; Real delta_dlc; Real T_axle;
  Real z_road_fl; Real z_road_fr; Real z_road_rl; Real z_road_rr;
  Real zs_fl; Real vzs_fl; Real v_rel_fl; Real c_fl; Real F_susp_fl; Real Fz_fl;
  Real zs_fr; Real vzs_fr; Real v_rel_fr; Real c_fr; Real F_susp_fr; Real Fz_fr;
  Real zs_rl; Real vzs_rl; Real v_rel_rl; Real c_rl; Real F_susp_rl; Real Fz_rl;
  Real zs_rr; Real vzs_rr; Real v_rel_rr; Real c_rr; Real F_susp_rr; Real Fz_rr;
  Real tau_arb_f; Real tau_arb_r; Real F_arb_f; Real F_arb_r;
  Real Fz_stat_f; Real Fz_stat_r;

  Real vw_x_fl; Real vw_y_fl; Real kappa_fl; Real alpha_fl; Real mu_fl; Real Fx_w_fl; Real Fy_w_fl; Real Fx_c_fl; Real Fy_c_fl;
  Real vw_x_fr; Real vw_y_fr; Real kappa_fr; Real alpha_fr; Real mu_fr; Real Fx_w_fr; Real Fy_w_fr; Real Fx_c_fr; Real Fy_c_fr;
  Real vw_x_rl; Real vw_y_rl; Real kappa_rl; Real alpha_rl; Real mu_rl; Real Fx_w_rl; Real Fy_w_rl; Real Fx_c_rl; Real Fy_c_rl;
  Real vw_x_rr; Real vw_y_rr; Real kappa_rr; Real alpha_rr; Real mu_rr; Real Fx_w_rr; Real Fy_w_rr; Real Fx_c_rr; Real Fy_c_rr;

  Real F_aero; Real Fx_total; Real Fy_total; Real Mz_total;
  Real ay "Lateral acceleration [m/s2]";
  Real ax "Longitudinal acceleration [m/s2]";

initial equation
  vx = vx0;
  omega_fl = vx0 / Rw;
  omega_fr = vx0 / Rw;
  omega_rl = vx0 / Rw;
  omega_rr = vx0 / Rw;

equation
  L = lf + lr;
  m_total = ms + 4.0 * mu_w;
  Fz_stat_f = 0.5 * m_total * g * lr / L;
  Fz_stat_r = 0.5 * m_total * g * lf / L;

  // Steering excitation selector
  delta_step = delta_amp * 0.5 * (1.0 + tanh((time - t_steer_start) / 0.05));
  delta_swd = if time < t_steer_start then 0.0
    elseif time < t_steer_start + 0.75 / steer_freq then
      delta_amp * sin(2.0 * 3.141592653589793 * steer_freq * (time - t_steer_start))
    elseif time < t_steer_start + 0.75 / steer_freq + 0.5 then
      -delta_amp
    elseif time < t_steer_start + 1.0 / steer_freq + 0.5 then
      delta_amp * sin(2.0 * 3.141592653589793 * steer_freq * (time - t_steer_start - 0.5))
    else
      0.0;
  delta_dlc = delta_amp * (exp(-((time - (t_steer_start + 0.6)) / 0.35)^2)
          - 1.6 * exp(-((time - (t_steer_start + 1.55)) / 0.38)^2)
          + 0.75 * exp(-((time - (t_steer_start + 2.55)) / 0.35)^2));
  delta = if steer_mode < 0.5 then delta_step elseif steer_mode < 1.5 then delta_swd else delta_dlc;

  // Smooth localized road elevation profile (0 at t=0)
  z_road_fl = road_bump_amp * exp(-((time - 1.2) / 0.15)^2);
  z_road_fr = road_bump_amp * exp(-((time - 1.3) / 0.15)^2);
  z_road_rl = road_bump_amp * exp(-((time - (1.2 + L / max(vx0, 1.0))) / 0.15)^2);
  z_road_rr = road_bump_amp * exp(-((time - (1.3 + L / max(vx0, 1.0))) / 0.15)^2);

  // Sprung corner displacements & velocities
  zs_fl = zs - lf * theta + 0.5 * tf * phi;
  vzs_fl = vzs - lf * q + 0.5 * tf * p;
  zs_fr = zs - lf * theta - 0.5 * tf * phi;
  vzs_fr = vzs - lf * q - 0.5 * tf * p;
  zs_rl = zs + lr * theta + 0.5 * tr * phi;
  vzs_rl = vzs + lr * q + 0.5 * tr * p;
  zs_rr = zs + lr * theta - 0.5 * tr * phi;
  vzs_rr = vzs + lr * q - 0.5 * tr * p;

  // Asymmetric compression/rebound suspension damping
  v_rel_fl = vzu_fl - vzs_fl;
  c_fl = 0.5 * (c_comp + c_reb) + 0.5 * (c_comp - c_reb) * tanh(v_rel_fl / 0.02);
  v_rel_fr = vzu_fr - vzs_fr;
  c_fr = 0.5 * (c_comp + c_reb) + 0.5 * (c_comp - c_reb) * tanh(v_rel_fr / 0.02);
  v_rel_rl = vzu_rl - vzs_rl;
  c_rl = 0.5 * (c_comp + c_reb) + 0.5 * (c_comp - c_reb) * tanh(v_rel_rl / 0.02);
  v_rel_rr = vzu_rr - vzs_rr;
  c_rr = 0.5 * (c_comp + c_reb) + 0.5 * (c_comp - c_reb) * tanh(v_rel_rr / 0.02);

  // Anti-roll bar restoring torques & corner reaction forces
  tau_arb_f = k_arb_f * (phi - (zu_fl - zu_fr) / tf);
  tau_arb_r = k_arb_r * (phi - (zu_rl - zu_rr) / tr);
  F_arb_f = tau_arb_f / tf;
  F_arb_r = tau_arb_r / tr;

  // Corner suspension forces (positive = upward on sprung mass, downward on unsprung mass)
  F_susp_fl = k_sf * (zu_fl - zs_fl) + c_fl * v_rel_fl - F_arb_f;
  F_susp_fr = k_sf * (zu_fr - zs_fr) + c_fr * v_rel_fr + F_arb_f;
  F_susp_rl = k_sr * (zu_rl - zs_rl) + c_rl * v_rel_rl - F_arb_r;
  F_susp_rr = k_sr * (zu_rr - zs_rr) + c_rr * v_rel_rr + F_arb_r;

  // Dynamic vertical tire loads
  Fz_fl = max(50.0, Fz_stat_f + k_tire * (z_road_fl - zu_fl) - c_tire * vzu_fl);
  Fz_fr = max(50.0, Fz_stat_f + k_tire * (z_road_fr - zu_fr) - c_tire * vzu_fr);
  Fz_rl = max(50.0, Fz_stat_r + k_tire * (z_road_rl - zu_rl) - c_tire * vzu_rl);
  Fz_rr = max(50.0, Fz_stat_r + k_tire * (z_road_rr - zu_rr) - c_tire * vzu_rr);

  // 4 Unsprung vertical equations of motion
  der(zu_fl) = vzu_fl;
  mu_w * der(vzu_fl) = (Fz_fl - Fz_stat_f) - F_susp_fl;
  der(zu_fr) = vzu_fr;
  mu_w * der(vzu_fr) = (Fz_fr - Fz_stat_f) - F_susp_fr;
  der(zu_rl) = vzu_rl;
  mu_w * der(vzu_rl) = (Fz_rl - Fz_stat_r) - F_susp_rl;
  der(zu_rr) = vzu_rr;
  mu_w * der(vzu_rr) = (Fz_rr - Fz_stat_r) - F_susp_rr;

  // 4-Corner combined-slip Pacejka horizontal tire forces with load-sensitive friction
  vw_x_fl = (vx - 0.5 * tf * r) * cos(delta) + (vy + lf * r) * sin(delta);
  vw_y_fl = -(vx - 0.5 * tf * r) * sin(delta) + (vy + lf * r) * cos(delta);
  kappa_fl = (Rw * omega_fl - vw_x_fl) / max(abs(vw_x_fl), 1.0);
  alpha_fl = -atan(vw_y_fl / max(abs(vw_x_fl), 1.0));
  mu_fl = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_fl - Fz0) / Fz0));
  Fx_w_fl = cos(1.05 * atan(12.0 * alpha_fl)) * mu_fl * Fz_fl * sin(Cx * atan(Bx * kappa_fl - Ex * (Bx * kappa_fl - atan(Bx * kappa_fl))));
  Fy_w_fl = cos(1.02 * atan(11.0 * kappa_fl)) * mu_fl * Fz_fl * sin(Cy * atan(By_f * alpha_fl - Ey * (By_f * alpha_fl - atan(By_f * alpha_fl))));
  Fx_c_fl = Fx_w_fl * cos(delta) - Fy_w_fl * sin(delta);
  Fy_c_fl = Fx_w_fl * sin(delta) + Fy_w_fl * cos(delta);

  vw_x_fr = (vx + 0.5 * tf * r) * cos(delta) + (vy + lf * r) * sin(delta);
  vw_y_fr = -(vx + 0.5 * tf * r) * sin(delta) + (vy + lf * r) * cos(delta);
  kappa_fr = (Rw * omega_fr - vw_x_fr) / max(abs(vw_x_fr), 1.0);
  alpha_fr = -atan(vw_y_fr / max(abs(vw_x_fr), 1.0));
  mu_fr = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_fr - Fz0) / Fz0));
  Fx_w_fr = cos(1.05 * atan(12.0 * alpha_fr)) * mu_fr * Fz_fr * sin(Cx * atan(Bx * kappa_fr - Ex * (Bx * kappa_fr - atan(Bx * kappa_fr))));
  Fy_w_fr = cos(1.02 * atan(11.0 * kappa_fr)) * mu_fr * Fz_fr * sin(Cy * atan(By_f * alpha_fr - Ey * (By_f * alpha_fr - atan(By_f * alpha_fr))));
  Fx_c_fr = Fx_w_fr * cos(delta) - Fy_w_fr * sin(delta);
  Fy_c_fr = Fx_w_fr * sin(delta) + Fy_w_fr * cos(delta);

  vw_x_rl = vx - 0.5 * tr * r;
  vw_y_rl = vy - lr * r;
  kappa_rl = (Rw * omega_rl - vw_x_rl) / max(abs(vw_x_rl), 1.0);
  alpha_rl = -atan(vw_y_rl / max(abs(vw_x_rl), 1.0));
  mu_rl = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_rl - Fz0) / Fz0));
  Fx_w_rl = cos(1.05 * atan(12.0 * alpha_rl)) * mu_rl * Fz_rl * sin(Cx * atan(Bx * kappa_rl - Ex * (Bx * kappa_rl - atan(Bx * kappa_rl))));
  Fy_w_rl = cos(1.02 * atan(11.0 * kappa_rl)) * mu_rl * Fz_rl * sin(Cy * atan(By_r * alpha_rl - Ey * (By_r * alpha_rl - atan(By_r * alpha_rl))));
  Fx_c_rl = Fx_w_rl;
  Fy_c_rl = Fy_w_rl;

  vw_x_rr = vx + 0.5 * tr * r;
  vw_y_rr = vy - lr * r;
  kappa_rr = (Rw * omega_rr - vw_x_rr) / max(abs(vw_x_rr), 1.0);
  alpha_rr = -atan(vw_y_rr / max(abs(vw_x_rr), 1.0));
  mu_rr = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_rr - Fz0) / Fz0));
  Fx_w_rr = cos(1.05 * atan(12.0 * alpha_rr)) * mu_rr * Fz_rr * sin(Cx * atan(Bx * kappa_rr - Ex * (Bx * kappa_rr - atan(Bx * kappa_rr))));
  Fy_w_rr = cos(1.02 * atan(11.0 * kappa_rr)) * mu_rr * Fz_rr * sin(Cy * atan(By_r * alpha_rr - Ey * (By_r * alpha_rr - atan(By_r * alpha_rr))));
  Fx_c_rr = Fx_w_rr;
  Fy_c_rr = Fy_w_rr;

  // 4 Wheel Spin DOFs
  T_axle = T_drive_cmd + speed_hold_gain * (vx0 - vx);
  Iw * der(omega_fl) = 0.25 * T_axle - Rw * Fx_w_fl - b_w * omega_fl;
  Iw * der(omega_fr) = 0.25 * T_axle - Rw * Fx_w_fr - b_w * omega_fr;
  Iw * der(omega_rl) = 0.25 * T_axle - Rw * Fx_w_rl - b_w * omega_rl;
  Iw * der(omega_rr) = 0.25 * T_axle - Rw * Fx_w_rr - b_w * omega_rr;

  // Net horizontal forces and yaw moment
  F_aero = 0.5 * rho_air * CdA * vx * abs(vx);
  Fx_total = Fx_c_fl + Fx_c_fr + Fx_c_rl + Fx_c_rr - F_aero;
  Fy_total = Fy_c_fl + Fy_c_fr + Fy_c_rl + Fy_c_rr;
  Mz_total = lf * (Fy_c_fl + Fy_c_fr) - lr * (Fy_c_rl + Fy_c_rr)
           + 0.5 * tf * (Fx_c_fr - Fx_c_fl) + 0.5 * tr * (Fx_c_rr - Fx_c_rl);

  // 6-DOF Sprung Mass Equations of Motion
  ax = Fx_total / m_total;
  ay = Fy_total / m_total;
  der(vx) = ax + r * vy;
  der(vy) = ay - r * vx;
  der(r) = Mz_total / Iz;

  der(zs) = vzs;
  ms * der(vzs) = F_susp_fl + F_susp_fr + F_susp_rl + F_susp_rr;

  der(phi) = p;
  Ix * der(p) = 0.5 * tf * (F_susp_fl - F_susp_fr) + 0.5 * tr * (F_susp_rl - F_susp_rr) + Fy_total * h_cg;

  der(theta) = q;
  Iy * der(q) = -lf * (F_susp_fl + F_susp_fr) + lr * (F_susp_rl + F_susp_rr) - Fx_total * h_cg;

  // Global pose
  der(psi) = r;
  der(X) = vx * cos(psi) - vy * sin(psi);
  der(Y) = vx * sin(psi) + vy * cos(psi);

  annotation(experiment(StartTime = 0.0, StopTime = 6.0, Interval = 0.01));
end Vehicle14DOF;
