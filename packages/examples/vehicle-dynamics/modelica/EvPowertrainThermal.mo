// SPDX-License-Identifier: AGPL-3.0-or-later

model EvPowertrainThermal
  "EV PMSM Traction Motor, Inverter Loss Map, 2-RC Thevenin Li-ion Battery, Lumped Thermal ODE, Regen Blender & ABS Slip Controller"

  // Vehicle & wheel parameters
  parameter Real m = 1850.0 "Vehicle mass [kg]";
  parameter Real Rw = 0.33 "Wheel radius [m]";
  parameter Real Iw = 1.40 "Equivalent wheel+drivetrain inertia [kg.m2]";
  parameter Real gear_ratio = 9.2 "Single-speed reduction gear ratio [-]";
  parameter Real g = 9.81 "Gravitational acceleration [m/s2]";
  parameter Real mu_road = 0.85 "Road friction coefficient [-]";
  parameter Real rho_air = 1.225 "Air density [kg/m3]";
  parameter Real CdA = 0.60 "Aerodynamic drag area [m2]";
  parameter Real Cr = 0.011 "Rolling resistance coefficient [-]";

  // PMSM motor & inverter parameters
  parameter Real T_motor_max = 360.0 "Peak motor torque [N.m]";
  parameter Real T_regen_max = 260.0 "Peak regenerative braking torque [N.m]";
  parameter Real omega_base = 420.0 "Motor base speed [rad/s]";
  parameter Real P_motor_max = 150000.0 "Peak motor shaft power [W]";
  parameter Real k_cu = 0.065 "Motor copper loss coefficient [W/(N.m)^2]";
  parameter Real k_fe = 0.012 "Motor iron/core loss coefficient [W/(rad/s)^2]";
  parameter Real P_inv0 = 180.0 "Inverter quiescent/gate loss [W]";
  parameter Real k_inv1 = 3.5 "Inverter linear switching/conduction loss [W/N.m]";
  parameter Real k_inv2 = 0.025 "Inverter quadratic I2R loss [W/(N.m)^2]";

  // 2-RC Thevenin Li-ion battery pack parameters (108s pack ~400V nominal)
  parameter Real Q_nom_Ah = 180.0 "Pack nominal capacity [A.h]";
  parameter Real SOC0 = 0.78 "Initial State of Charge [-]";
  parameter Real R0_ref = 0.032 "Pack ohmic resistance at 25 C [Ohm]";
  parameter Real R1 = 0.018 "Fast RC polarization resistance [Ohm]";
  parameter Real C1 = 1800.0 "Fast RC polarization capacitance [F]";
  parameter Real R2 = 0.028 "Slow diffusion RC resistance [Ohm]";
  parameter Real C2 = 16000.0 "Slow diffusion RC capacitance [F]";
  parameter Real beta_r = 1800.0 "Arrhenius resistance temperature sensitivity [K]";

  // Lumped cell & coolant thermal parameters
  parameter Real T_amb = 22.0 "Ambient temperature [degC]";
  parameter Real T_cell0 = 25.0 "Initial cell temperature [degC]";
  parameter Real T_cool0 = 23.0 "Initial coolant temperature [degC]";
  parameter Real C_th_cell = 42000.0 "Pack thermal capacitance [J/K]";
  parameter Real C_th_cool = 18000.0 "Coolant loop thermal capacitance [J/K]";
  parameter Real R_th_cc = 0.022 "Cell-to-coolant thermal resistance [K/W]";
  parameter Real h_rad = 180.0 "Radiator heat rejection conductance [W/K]";

  // Drive cycle & ABS/ESC slip controller parameters
  parameter Real vx0 = 5.0 "Initial vehicle velocity [m/s]";
  parameter Real T_accel_cmd = 300.0 "Drive cycle acceleration motor torque [N.m]";
  parameter Real T_brake_wheel_cmd = 2600.0 "Brake cycle total wheel braking torque [N.m]";
  parameter Real t_accel_end = 6.0 "End of acceleration phase [s]";
  parameter Real t_cruise_end = 9.0 "End of cruise / start of regen braking phase [s]";
  parameter Real kappa_abs_thresh = 0.14 "ABS longitudinal slip threshold [-]";
  parameter Real abs_gain = 10.0 "ABS slip reduction sharpness [-]";

  // Continuous states
  Real vx(start = 5.0) "Vehicle longitudinal speed [m/s]";
  Real omega_w(start = 15.151515) "Equivalent wheel angular velocity [rad/s]";
  Real X(start = 0.0) "Distance traveled [m]";
  Real SOC(start = 0.78) "Battery State of Charge [-]";
  Real V_rc1(start = 0.0) "Fast RC polarization voltage [V]";
  Real V_rc2(start = 0.0) "Slow RC concentration voltage [V]";
  Real T_cell(start = 25.0) "Lumped battery cell temperature [degC]";
  Real T_coolant(start = 23.0) "Cooling loop fluid temperature [degC]";

  // Algebraic powertrain, battery, and control variables
  Real w_accel "Smooth acceleration phase gate [-]";
  Real w_brake "Smooth braking phase gate [-]";
  Real omega_m "Motor angular velocity [rad/s]";
  Real T_mot_limit "Speed-dependent peak motor torque [N.m]";
  Real T_regen_avail "Available regen motor torque [N.m]";
  Real T_wheel_req "Driver requested wheel torque (+drive / -brake) [N.m]";
  Real kappa "Longitudinal wheel slip ratio [-]";
  Real abs_scale "ABS/ESC torque modulation factor in (0, 1] [-]";
  Real T_mot_raw "Pre-ABS motor torque [N.m]";
  Real T_motor "Actual PMSM shaft torque [N.m]";
  Real T_mech_brake "Blended mechanical friction brake torque at wheel [N.m]";
  Real T_wheel_net "Net traction/braking torque applied to wheel [N.m]";

  Real Fx_tire "Pacejka longitudinal tire force [N]";
  Real F_aero "Aerodynamic drag force [N]";
  Real F_roll "Rolling resistance force [N]";

  Real P_mech "Motor mechanical shaft power [W]";
  Real P_cu "Motor copper loss [W]";
  Real P_fe "Motor iron loss [W]";
  Real P_inv "Inverter loss [W]";
  Real P_loss "Total motor + inverter loss [W]";
  Real P_dc "DC bus electrical power (+discharge, -charge) [W]";
  Real eta_drive "Instantaneous motor+inverter efficiency [-]";

  Real V_oc "Battery open-circuit voltage [V]";
  Real R0 "Temperature-dependent ohmic resistance [Ohm]";
  Real V_int "Internal voltage after RC polarization [V]";
  Real disc "Quadratic solver discriminant [V2]";
  Real I_pack "Battery pack current (+discharge, -charge) [A]";
  Real V_term "Battery terminal voltage [V]";
  Real Q_bat "Battery internal Joule + polarization heat generation [W]";

initial equation
  vx = vx0;
  omega_w = vx0 / Rw;
  SOC = SOC0;
  T_cell = T_cell0;
  T_coolant = T_cool0;

equation
  // Smooth drive-cycle scheduling: accel [0..6s], cruise [6..9s], regen+ABS brake [9..15s]
  w_accel = 0.5 * (1.0 - tanh((time - t_accel_end) / 0.08));
  w_brake = 0.5 * (1.0 + tanh((time - t_cruise_end) / 0.08)) * 0.5 * (1.0 + tanh((vx - 1.5) / 0.4));

  omega_m = gear_ratio * omega_w;
  T_mot_limit = min(T_motor_max, P_motor_max / max(abs(omega_m), 1.0));

  // Driver wheel torque request (positive drive, negative brake)
  T_wheel_req = w_accel * gear_ratio * min(T_accel_cmd, T_mot_limit) - w_brake * T_brake_wheel_cmd;

  // Longitudinal tire slip & smooth ABS/ESC torque limiter
  kappa = (Rw * omega_w - vx) / max(abs(vx), 1.5);
  abs_scale = 1.0 - 0.85 * 0.5 * (1.0 + tanh(abs_gain * (abs(kappa) - kappa_abs_thresh)));

  // Regenerative braking torque blender (limited by motor regen, speed fadeout, and SOC < 0.95)
  T_regen_avail = min(T_regen_max, T_mot_limit)
                  * min(1.0, max(0.0, (vx - 1.5) / 3.0))
                  * min(1.0, max(0.0, (0.95 - SOC) / 0.05));

  T_mot_raw = if T_wheel_req >= 0.0
              then min(T_wheel_req / gear_ratio, T_mot_limit)
              else -min(-T_wheel_req / gear_ratio, T_regen_avail);

  T_motor = abs_scale * T_mot_raw;
  T_mech_brake = if T_wheel_req < 0.0
                 then abs_scale * max(0.0, -T_wheel_req - gear_ratio * (-T_mot_raw))
                 else 0.0;
  T_wheel_net = gear_ratio * T_motor - T_mech_brake;

  // Longitudinal Pacejka tire force & vehicle kinematics
  Fx_tire = mu_road * m * g * sin(1.62 * atan(16.0 * kappa - 0.35 * (16.0 * kappa - atan(16.0 * kappa))));
  F_aero = 0.5 * rho_air * CdA * vx * abs(vx);
  F_roll = Cr * m * g * tanh(vx / 0.5);

  Iw * der(omega_w) = T_wheel_net - Rw * Fx_tire;
  m * der(vx) = Fx_tire - F_aero - F_roll;
  der(X) = vx;

  // PMSM + Inverter efficiency & loss map
  P_mech = T_motor * omega_m;
  P_cu = k_cu * T_motor * T_motor;
  P_fe = k_fe * omega_m * omega_m;
  P_inv = P_inv0 + k_inv1 * abs(T_motor) + k_inv2 * T_motor * T_motor;
  P_loss = P_cu + P_fe + P_inv;
  P_dc = P_mech + P_loss;
  eta_drive = if P_mech >= 0.0 then P_mech / max(P_dc, 10.0) else max(-P_dc, 0.0) / max(-P_mech, 10.0);

  // 2-RC Thevenin Li-ion Battery Pack
  V_oc = 335.0 + 95.0 * SOC - 25.0 * (1.0 - SOC)^2 + 8.0 * log(max(SOC, 0.02) / 0.5);
  R0 = R0_ref * exp(beta_r * (1.0 / (T_cell + 273.15) - 1.0 / 298.15));
  V_int = V_oc - V_rc1 - V_rc2;
  disc = max(1.0, V_int * V_int - 4.0 * R0 * P_dc);
  I_pack = (V_int - sqrt(disc)) / (2.0 * R0);
  V_term = V_int - I_pack * R0;

  der(SOC) = -I_pack / (Q_nom_Ah * 3600.0);
  der(V_rc1) = -V_rc1 / (R1 * C1) + I_pack / C1;
  der(V_rc2) = -V_rc2 / (R2 * C2) + I_pack / C2;

  // Lumped Cell & Coolant Thermal ODE
  Q_bat = I_pack * I_pack * R0 + V_rc1 * V_rc1 / R1 + V_rc2 * V_rc2 / R2;
  C_th_cell * der(T_cell) = Q_bat - (T_cell - T_coolant) / R_th_cc;
  C_th_cool * der(T_coolant) = (T_cell - T_coolant) / R_th_cc + 0.35 * P_loss - h_rad * (T_coolant - T_amb);

  annotation(experiment(StartTime = 0.0, StopTime = 15.0, Interval = 0.02));
end EvPowertrainThermal;
