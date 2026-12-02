// SPDX-License-Identifier: AGPL-3.0-or-later

model Vehicle7DOF
  "7-DOF Planar Vehicle Model with 4-Wheel Spin, Load Transfer, and Combined-Slip Pacejka Tires"

  // Vehicle mass, geometry, and inertia
  parameter Real m = 1820.0 "Vehicle total mass [kg]";
  parameter Real Iz = 3100.0 "Yaw moment of inertia [kg.m2]";
  parameter Real lf = 1.30 "CG to front axle distance [m]";
  parameter Real lr = 1.48 "CG to rear axle distance [m]";
  parameter Real tf = 1.60 "Front track width [m]";
  parameter Real tr = 1.60 "Rear track width [m]";
  parameter Real h_cg = 0.52 "CG height above ground [m]";
  parameter Real k_roll_f = 0.62 "Front roll stiffness distribution fraction [-]";
  parameter Real g = 9.81 "Gravitational acceleration [m/s2]";
  parameter Real mu_road = 0.90 "Road-tire friction coefficient [-]";

  // Wheel & aerodynamic parameters
  parameter Real Rw = 0.33 "Effective rolling wheel radius [m]";
  parameter Real Iw = 1.35 "Wheel rotational inertia [kg.m2]";
  parameter Real b_w = 0.08 "Wheel bearing viscous damping [N.m.s/rad]";
  parameter Real rho_air = 1.225 "Air density [kg/m3]";
  parameter Real CdA = 0.62 "Aerodynamic drag area [m2]";
  parameter Real tau_lt = 0.015 "Load-transfer compliance lag time constant [s]";

  // Simplified combined-slip Pacejka tire parameters
  parameter Real Bx = 16.0 "Longitudinal stiffness factor [-]";
  parameter Real Cx = 1.60 "Longitudinal shape factor [-]";
  parameter Real Ex = 0.35 "Longitudinal curvature factor [-]";
  parameter Real By_f = 11.0 "Front lateral stiffness factor [-]";
  parameter Real By_r = 14.5 "Rear lateral stiffness factor [-]";
  parameter Real Cy = 1.38 "Lateral shape factor [-]";
  parameter Real Ey = -0.35 "Lateral curvature factor [-]";
  parameter Real Fz0 = 4500.0 "Nominal vertical load per wheel [N]";
  parameter Real dfz_mu = -0.10 "Load-sensitivity friction slope [-]";

  // Excitation parameters
  parameter Real vx0 = 22.0 "Initial longitudinal speed [m/s]";
  parameter Real delta_amp = 0.05 "Steering angle amplitude [rad]";
  parameter Real steer_freq = 0.7 "Sine-with-dwell frequency [Hz]";
  parameter Real steer_mode = 0.0 "0=step, 1=FMVSS126 sine-with-dwell, 2=ISO3888-2 DLC";
  parameter Real t_steer_start = 0.5 "Maneuver start time [s]";
  parameter Real T_drive_cmd = 120.0 "Total drive torque command [N.m]";
  parameter Real speed_hold_gain = 180.0 "Cruise speed-hold torque gain [N.m/(m/s)]";

  // 7-DOF Continuous States + Pose + Load-Transfer Compliance States
  Real vx(start = 22.0) "Chassis longitudinal velocity [m/s]";
  Real vy(start = 0.0) "Chassis lateral velocity [m/s]";
  Real r(start = 0.0) "Chassis yaw rate [rad/s]";
  Real omega_fl(start = 66.6666667) "Front-left wheel spin [rad/s]";
  Real omega_fr(start = 66.6666667) "Front-right wheel spin [rad/s]";
  Real omega_rl(start = 66.6666667) "Rear-left wheel spin [rad/s]";
  Real omega_rr(start = 66.6666667) "Rear-right wheel spin [rad/s]";
  Real psi(start = 0.0) "Global yaw heading [rad]";
  Real X(start = 0.0) "Global X position [m]";
  Real Y(start = 0.0) "Global Y position [m]";
  Real ax_lt(start = 0.0) "Filtered longitudinal acceleration for load transfer [m/s2]";
  Real ay_lt(start = 0.0) "Filtered lateral acceleration for load transfer [m/s2]";

  // Steering & torque commands
  Real delta "Front wheel steer angle [rad]";
  Real delta_step "Step steer component [rad]";
  Real delta_swd "FMVSS 126 sine-with-dwell component [rad]";
  Real delta_dlc "ISO 3888-2 double-lane-change component [rad]";
  Real T_axle "Total drive torque split to rear/AWD [N.m]";
  Real L "Wheelbase [m]";

  // Vertical loads
  Real Fz_fl "Front-left normal load [N]";
  Real Fz_fr "Front-right normal load [N]";
  Real Fz_rl "Rear-left normal load [N]";
  Real Fz_rr "Rear-right normal load [N]";

  // Wheel hub velocities, slips, and forces
  Real vw_x_fl; Real vw_y_fl; Real kappa_fl; Real alpha_fl; Real mu_fl; Real Fx_w_fl; Real Fy_w_fl; Real Fx_c_fl; Real Fy_c_fl;
  Real vw_x_fr; Real vw_y_fr; Real kappa_fr; Real alpha_fr; Real mu_fr; Real Fx_w_fr; Real Fy_w_fr; Real Fx_c_fr; Real Fy_c_fr;
  Real vw_x_rl; Real vw_y_rl; Real kappa_rl; Real alpha_rl; Real mu_rl; Real Fx_w_rl; Real Fy_w_rl; Real Fx_c_rl; Real Fy_c_rl;
  Real vw_x_rr; Real vw_y_rr; Real kappa_rr; Real alpha_rr; Real mu_rr; Real Fx_w_rr; Real Fy_w_rr; Real Fx_c_rr; Real Fy_c_rr;

  // Chassis forces & observables
  Real F_aero "Aerodynamic drag [N]";
  Real Fx_total "Net longitudinal force in chassis frame [N]";
  Real Fy_total "Net lateral force in chassis frame [N]";
  Real Mz_total "Net yaw moment [N.m]";
  Real ax "Body longitudinal acceleration [m/s2]";
  Real ay "Body lateral acceleration [m/s2]";
  Real beta "Chassis sideslip angle [rad]";

initial equation
  vx = vx0;
  omega_fl = vx0 / Rw;
  omega_fr = vx0 / Rw;
  omega_rl = vx0 / Rw;
  omega_rr = vx0 / Rw;

equation
  L = lf + lr;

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

  // Longitudinal + lateral load transfer (compliant first-order filtered)
  Fz_fl = max(100.0, 0.5 * m * g * lr / L - 0.5 * m * h_cg * ax_lt / L - k_roll_f * m * h_cg * ay_lt / tf);
  Fz_fr = max(100.0, 0.5 * m * g * lr / L - 0.5 * m * h_cg * ax_lt / L + k_roll_f * m * h_cg * ay_lt / tf);
  Fz_rl = max(100.0, 0.5 * m * g * lf / L + 0.5 * m * h_cg * ax_lt / L - (1.0 - k_roll_f) * m * h_cg * ay_lt / tr);
  Fz_rr = max(100.0, 0.5 * m * g * lf / L + 0.5 * m * h_cg * ax_lt / L + (1.0 - k_roll_f) * m * h_cg * ay_lt / tr);

  // Front-left wheel kinematics & combined-slip Pacejka forces
  vw_x_fl = (vx - 0.5 * tf * r) * cos(delta) + (vy + lf * r) * sin(delta);
  vw_y_fl = -(vx - 0.5 * tf * r) * sin(delta) + (vy + lf * r) * cos(delta);
  kappa_fl = (Rw * omega_fl - vw_x_fl) / max(abs(vw_x_fl), 1.0);
  alpha_fl = -atan(vw_y_fl / max(abs(vw_x_fl), 1.0));
  mu_fl = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_fl - Fz0) / Fz0));
  Fx_w_fl = cos(1.05 * atan(12.0 * alpha_fl)) * mu_fl * Fz_fl * sin(Cx * atan(Bx * kappa_fl - Ex * (Bx * kappa_fl - atan(Bx * kappa_fl))));
  Fy_w_fl = cos(1.02 * atan(11.0 * kappa_fl)) * mu_fl * Fz_fl * sin(Cy * atan(By_f * alpha_fl - Ey * (By_f * alpha_fl - atan(By_f * alpha_fl))));
  Fx_c_fl = Fx_w_fl * cos(delta) - Fy_w_fl * sin(delta);
  Fy_c_fl = Fx_w_fl * sin(delta) + Fy_w_fl * cos(delta);

  // Front-right wheel kinematics & combined-slip Pacejka forces
  vw_x_fr = (vx + 0.5 * tf * r) * cos(delta) + (vy + lf * r) * sin(delta);
  vw_y_fr = -(vx + 0.5 * tf * r) * sin(delta) + (vy + lf * r) * cos(delta);
  kappa_fr = (Rw * omega_fr - vw_x_fr) / max(abs(vw_x_fr), 1.0);
  alpha_fr = -atan(vw_y_fr / max(abs(vw_x_fr), 1.0));
  mu_fr = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_fr - Fz0) / Fz0));
  Fx_w_fr = cos(1.05 * atan(12.0 * alpha_fr)) * mu_fr * Fz_fr * sin(Cx * atan(Bx * kappa_fr - Ex * (Bx * kappa_fr - atan(Bx * kappa_fr))));
  Fy_w_fr = cos(1.02 * atan(11.0 * kappa_fr)) * mu_fr * Fz_fr * sin(Cy * atan(By_f * alpha_fr - Ey * (By_f * alpha_fr - atan(By_f * alpha_fr))));
  Fx_c_fr = Fx_w_fr * cos(delta) - Fy_w_fr * sin(delta);
  Fy_c_fr = Fx_w_fr * sin(delta) + Fy_w_fr * cos(delta);

  // Rear-left wheel kinematics & combined-slip Pacejka forces
  vw_x_rl = vx - 0.5 * tr * r;
  vw_y_rl = vy - lr * r;
  kappa_rl = (Rw * omega_rl - vw_x_rl) / max(abs(vw_x_rl), 1.0);
  alpha_rl = -atan(vw_y_rl / max(abs(vw_x_rl), 1.0));
  mu_rl = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_rl - Fz0) / Fz0));
  Fx_w_rl = cos(1.05 * atan(12.0 * alpha_rl)) * mu_rl * Fz_rl * sin(Cx * atan(Bx * kappa_rl - Ex * (Bx * kappa_rl - atan(Bx * kappa_rl))));
  Fy_w_rl = cos(1.02 * atan(11.0 * kappa_rl)) * mu_rl * Fz_rl * sin(Cy * atan(By_r * alpha_rl - Ey * (By_r * alpha_rl - atan(By_r * alpha_rl))));
  Fx_c_rl = Fx_w_rl;
  Fy_c_rl = Fy_w_rl;

  // Rear-right wheel kinematics & combined-slip Pacejka forces
  vw_x_rr = vx + 0.5 * tr * r;
  vw_y_rr = vy - lr * r;
  kappa_rr = (Rw * omega_rr - vw_x_rr) / max(abs(vw_x_rr), 1.0);
  alpha_rr = -atan(vw_y_rr / max(abs(vw_x_rr), 1.0));
  mu_rr = max(0.1, mu_road * (1.0 + dfz_mu * (Fz_rr - Fz0) / Fz0));
  Fx_w_rr = cos(1.05 * atan(12.0 * alpha_rr)) * mu_rr * Fz_rr * sin(Cx * atan(Bx * kappa_rr - Ex * (Bx * kappa_rr - atan(Bx * kappa_rr))));
  Fy_w_rr = cos(1.02 * atan(11.0 * kappa_rr)) * mu_rr * Fz_rr * sin(Cy * atan(By_r * alpha_rr - Ey * (By_r * alpha_rr - atan(By_r * alpha_rr))));
  Fx_c_rr = Fx_w_rr;
  Fy_c_rr = Fy_w_rr;

  // Drive torque split (AWD 50/50)
  T_axle = T_drive_cmd + speed_hold_gain * (vx0 - vx);
  Iw * der(omega_fl) = 0.25 * T_axle - Rw * Fx_w_fl - b_w * omega_fl;
  Iw * der(omega_fr) = 0.25 * T_axle - Rw * Fx_w_fr - b_w * omega_fr;
  Iw * der(omega_rl) = 0.25 * T_axle - Rw * Fx_w_rl - b_w * omega_rl;
  Iw * der(omega_rr) = 0.25 * T_axle - Rw * Fx_w_rr - b_w * omega_rr;

  // Net chassis forces & yaw moment
  F_aero = 0.5 * rho_air * CdA * vx * abs(vx);
  Fx_total = Fx_c_fl + Fx_c_fr + Fx_c_rl + Fx_c_rr - F_aero;
  Fy_total = Fy_c_fl + Fy_c_fr + Fy_c_rl + Fy_c_rr;
  Mz_total = lf * (Fy_c_fl + Fy_c_fr) - lr * (Fy_c_rl + Fy_c_rr)
           + 0.5 * tf * (Fx_c_fr - Fx_c_fl) + 0.5 * tr * (Fx_c_rr - Fx_c_rl);

  // Chassis planar ODEs
  ax = Fx_total / m;
  ay = Fy_total / m;
  der(vx) = ax + r * vy;
  der(vy) = ay - r * vx;
  der(r) = Mz_total / Iz;

  // Compliance-lagged acceleration for load transfer
  tau_lt * der(ax_lt) + ax_lt = ax;
  tau_lt * der(ay_lt) + ay_lt = ay;

  // Global kinematics & observables
  der(psi) = r;
  der(X) = vx * cos(psi) - vy * sin(psi);
  der(Y) = vx * sin(psi) + vy * cos(psi);
  beta = atan(vy / max(abs(vx), 1.0));

  annotation(experiment(StartTime = 0.0, StopTime = 6.0, Interval = 0.01));
end Vehicle7DOF;
