model REGFMA1Light "Clean-room WECC REGFM_A1 / OpenIPSL GFM Inverter Equivalent for NERC MOD-026 Step Validation"
  parameter Real V_inf = 1.0 "Grid infinite-bus voltage [pu]";
  parameter Real X_g = 0.12 "Grid + step-up transformer reactance [pu]";
  parameter Real X_v = 0.08 "Virtual output reactance [pu]";
  parameter Real T_v = 0.15 "GFM voltage/Q-droop loop time constant [s]";
  parameter Real K_q = 0.05 "Reactive power-voltage droop gain [pu/pu]";
  parameter Real M_p = 0.04 "Active power-frequency droop gain [pu/pu]";
  parameter Real T_p = 0.05 "Active power measurement filter time constant [s]";
  parameter Real T_w = 0.20 "Virtual inertia time constant [s]";
  parameter Real D_p = 2.0 "Virtual damping coefficient [pu]";
  parameter Real T_m = 0.01 "PMU/transducer measurement filter time constant [s]";
  parameter Real f_nom = 60.0 "Nominal grid frequency [Hz]";
  parameter Real p_ref = 0.80 "Active power reference [pu]";
  parameter Real step_pu = 0.05 "MOD-026 voltage reference step [pu]";
  parameter Real step_time = 0.20 "Voltage reference step instant [s]";

  Real v_int(start = 0.0) "Internal voltage integrator state [pu]";
  Real p_filt(start = 0.80) "Filtered active power [pu]";
  Real omega(start = 1.0) "Per-unit internal frequency [pu]";
  Real v_t(start = 1.0) "Measured terminal POI voltage magnitude [pu]";
  Real q_out(start = 0.0) "Measured reactive power injection into grid [pu]";
  Real v_ref "Voltage reference command [pu]";
  Real e_mag "Internal EMF magnitude [pu]";
  Real v_t_raw "Instantaneous terminal voltage [pu]";
  Real q_raw "Instantaneous reactive power [pu]";
  Real freq_hz "Terminal frequency [Hz]";
equation
  v_ref = if time >= step_time then 1.0 + step_pu else 1.0;
  e_mag = 1.0 + v_int;
  v_t_raw = (X_g * e_mag + X_v * V_inf) / (X_g + X_v);
  q_raw = (e_mag * (e_mag - V_inf)) / X_g;
  T_v * der(v_int) = (v_ref - v_t_raw) - K_q * q_raw;
  T_m * der(v_t) = v_t_raw - v_t;
  T_m * der(q_out) = q_raw - q_out;
  T_p * der(p_filt) = p_ref - p_filt;
  T_w * der(omega) = M_p * (p_ref - p_filt) - D_p * (omega - 1.0);
  freq_hz = f_nom * omega;
  annotation(experiment(StopTime = 2.0, Interval = 0.01));
end REGFMA1Light;
