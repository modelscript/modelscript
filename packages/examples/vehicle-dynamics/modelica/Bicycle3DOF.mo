// SPDX-License-Identifier: AGPL-3.0-or-later

model Bicycle3DOF
  "3-DOF Planar Bicycle Handling Model with Nonlinear Pacejka Cornering Saturation"

  // Vehicle inertial & geometric parameters
  parameter Real m = 1650.0 "Vehicle total mass [kg]";
  parameter Real Iz = 2850.0 "Yaw moment of inertia [kg.m2]";
  parameter Real lf = 1.25 "CG to front axle distance [m]";
  parameter Real lr = 1.45 "CG to rear axle distance [m]";
  parameter Real g = 9.81 "Gravitational acceleration [m/s2]";
  parameter Real mu_road = 0.90 "Road-tire friction coefficient [-]";

  // Aerodynamic & rolling resistance parameters
  parameter Real rho_air = 1.225 "Air density [kg/m3]";
  parameter Real CdA = 0.65 "Aerodynamic drag area [m2]";
  parameter Real Cr = 0.012 "Rolling resistance coefficient [-]";

  // Nonlinear Pacejka cornering parameters (per-axle)
  parameter Real B_f = 11.5 "Front axle stiffness factor [-]";
  parameter Real C_f = 1.38 "Front axle shape factor [-]";
  parameter Real E_f = -0.35 "Front axle curvature factor [-]";
  parameter Real B_r = 13.0 "Rear axle stiffness factor [-]";
  parameter Real C_r = 1.38 "Rear axle shape factor [-]";
  parameter Real E_r = -0.35 "Rear axle curvature factor [-]";

  // Excitation & initial condition parameters
  parameter Real vx0 = 20.0 "Initial longitudinal speed [m/s]";
  parameter Real delta_amp = 0.04 "Steering angle amplitude [rad]";
  parameter Real steer_freq = 0.7 "Steering frequency [Hz] (sine-with-dwell mode)";
  parameter Real steer_mode = 0.0 "0=step steer, 1=sine-with-dwell, 2=double-lane-change";
  parameter Real t_steer_start = 0.5 "Maneuver start time [s]";
  parameter Real F_drive_cmd = 300.0 "Net drive/brake force command [N]";
  parameter Real speed_hold_gain = 400.0 "Optional cruise speed-hold feedback gain [N/(m/s)]";

  // Continuous state variables (3-DOF velocities + 3-DOF global pose)
  Real vx(start = 20.0) "Body-frame longitudinal velocity [m/s]";
  Real vy(start = 0.0) "Body-frame lateral velocity [m/s]";
  Real r(start = 0.0) "Yaw angular velocity [rad/s]";
  Real psi(start = 0.0) "Global heading angle [rad]";
  Real X(start = 0.0) "Global X position [m]";
  Real Y(start = 0.0) "Global Y position [m]";

  // Algebraic outputs & signals
  Real delta "Front wheel steering angle [rad]";
  Real delta_step "Step steer component [rad]";
  Real delta_swd "FMVSS 126 sine-with-dwell component [rad]";
  Real delta_dlc "ISO 3888-2 double-lane-change component [rad]";
  Real F_drive "Applied longitudinal drive/brake force [N]";
  Real Fz_f "Front axle static normal load [N]";
  Real Fz_r "Rear axle static normal load [N]";
  Real vx_safe "Bounded longitudinal speed for slip angle calculation [m/s]";
  Real alpha_f "Front axle slip angle [rad]";
  Real alpha_r "Rear axle slip angle [rad]";
  Real Fyf "Front lateral tire force [N]";
  Real Fyr "Rear lateral tire force [N]";
  Real F_aero "Aerodynamic drag force [N]";
  Real F_roll "Rolling resistance force [N]";
  Real ay "Lateral acceleration [m/s2]";
  Real beta "Vehicle sideslip angle [rad]";

initial equation
  vx = vx0;

equation
  // Static axle load distribution
  Fz_f = m * g * lr / (lf + lr);
  Fz_r = m * g * lf / (lf + lr);

  // Steering profile selector (0: smooth step, 1: sine-with-dwell, 2: double-lane-change)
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

  // Drive force with optional cruise speed-hold controller
  F_drive = F_drive_cmd + speed_hold_gain * (vx0 - vx);

  // Slip angles
  vx_safe = max(vx, 1.0);
  alpha_f = delta - atan((vy + lf * r) / vx_safe);
  alpha_r = -atan((vy - lr * r) / vx_safe);

  // Nonlinear Pacejka lateral tire forces with road friction scaling
  Fyf = mu_road * Fz_f * sin(C_f * atan(B_f * alpha_f - E_f * (B_f * alpha_f - atan(B_f * alpha_f))));
  Fyr = mu_road * Fz_r * sin(C_r * atan(B_r * alpha_r - E_r * (B_r * alpha_r - atan(B_r * alpha_r))));

  // Resistive forces
  F_aero = 0.5 * rho_air * CdA * vx * abs(vx);
  F_roll = Cr * m * g * tanh(vx / 0.5);

  // 3-DOF Planar equations of motion
  m * (der(vx) - r * vy) = F_drive - F_aero - F_roll - Fyf * sin(delta);
  m * (der(vy) + r * vx) = Fyf * cos(delta) + Fyr;
  Iz * der(r) = lf * Fyf * cos(delta) - lr * Fyr;

  // Global planar kinematics
  der(psi) = r;
  der(X) = vx * cos(psi) - vy * sin(psi);
  der(Y) = vx * sin(psi) + vy * cos(psi);

  // Observables
  ay = der(vy) + r * vx;
  beta = atan(vy / vx_safe);

  annotation(experiment(StartTime = 0.0, StopTime = 6.0, Interval = 0.01));
end Bicycle3DOF;
