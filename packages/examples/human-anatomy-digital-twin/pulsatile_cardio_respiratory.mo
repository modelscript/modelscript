model PulsatileCardioRespiratory
  "Time-varying Suga-Sagawa elastance left ventricle, diode valves, Windkessel aorta, and tidal lung mechanics (FMA:7088, FMA:3734, FMA:7195, FMA:13295)"

  // Cardiovascular parameters (Heart FMA:7088, Aorta FMA:3734)
  parameter Real HR = 72.0 "Heart rate [beats/min]";
  parameter Real E_min = 0.06 "Diastolic ventricular elastance [mmHg/mL]";
  parameter Real E_max = 2.50 "End-systolic ventricular elastance [mmHg/mL]";
  parameter Real V0 = 10.0 "Unstressed ventricular volume [mL]";
  parameter Real P_LA = 7.8 "Left atrial filling pressure [mmHg]";
  parameter Real P_ven = 5.0 "Central venous pressure [mmHg]";
  parameter Real R_mv = 0.008 "Mitral valve resistance [mmHg*s/mL]";
  parameter Real R_av = 0.015 "Aortic valve resistance [mmHg*s/mL]";
  parameter Real R_sys = 1.09 "Systemic vascular resistance [mmHg*s/mL]";
  parameter Real C_art = 1.40 "Arterial compliance [mL/mmHg]";

  // Respiratory parameters (Lung FMA:7195, Diaphragm FMA:13295)
  parameter Real RR = 14.0 "Respiratory rate [breaths/min]";
  parameter Real V_FRC = 2.40 "Functional residual capacity [L]";
  parameter Real V_T = 0.50 "Tidal volume [L]";
  parameter Real SpO2_mean = 97.8 "Baseline arterial oxygen saturation [%]";

  // Dynamic physiological states
  Real V_LV(start = 120.0) "Left ventricular volume [mL]";
  Real P_aorta(start = 82.0) "Aortic root pressure [mmHg]";
  Real V_lung(start = 2.40) "Total lung gas volume [L]";

  // Algebraic outputs
  Real phi "Cardiac cycle phase in [0, 1)";
  Real E_LV "Time-varying ventricular elastance [mmHg/mL]";
  Real P_LV "Left ventricular pressure [mmHg]";
  Real Q_mitral "Mitral inflow [mL/s]";
  Real Q_aorta "Aortic ejection flow [mL/s]";
  Real Q_sys "Systemic capillary outflow [mL/s]";
  Real SpO2 "Arterial oxygen saturation [%]";

protected
  constant Real pi = 3.141592653589793;
  Real T_beat;
  Real act;

equation
  T_beat = 60.0 / HR;
  phi = mod(time, T_beat) / T_beat;
  act = if phi < 0.35 then sin(pi * phi / 0.35) ^ 2 else 0.0;
  E_LV = E_min + (E_max - E_min) * act;
  P_LV = E_LV * max(0.0, V_LV - V0);

  Q_mitral = if P_LA > P_LV then (P_LA - P_LV) / R_mv else 0.0;
  Q_aorta = if P_LV > P_aorta then (P_LV - P_aorta) / R_av else 0.0;
  Q_sys = (P_aorta - P_ven) / R_sys;

  der(V_LV) = Q_mitral - Q_aorta;
  der(P_aorta) = (Q_aorta - Q_sys) / C_art;
  der(V_lung) = (V_T * 0.5) * (2.0 * pi * RR / 60.0) * sin(2.0 * pi * (RR / 60.0) * time);

  SpO2 = SpO2_mean + 0.3 * sin(2.0 * pi * (RR / 60.0) * time);

  annotation(
    experiment(StartTime = 0, StopTime = 4.0, Interval = 0.002),
    __modelscript(
      fmaIds = {"FMA:7088", "FMA:3734", "FMA:7195", "FMA:13295"},
      coordinateFrame = "threejs"
    )
  );
end PulsatileCardioRespiratory;
