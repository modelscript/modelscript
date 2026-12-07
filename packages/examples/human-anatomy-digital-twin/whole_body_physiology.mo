model WholeBodyPhysiology
  "Coupled cardiovascular Windkessel, respiratory oxygenation, and core-shell thermoregulation (FMA:7088, FMA:7195, FMA:3734)"

  // Cardiovascular parameters (Heart FMA:7088, Aorta FMA:3734)
  parameter Real HR = 72.0 "Heart rate [beats/min]";
  parameter Real SV = 0.072 "Stroke volume [L/beat]";
  parameter Real R_sys = 17.5 "Systemic vascular resistance [mmHg*min/L]";
  parameter Real C_art = 0.015 "Arterial compliance [L/mmHg]";
  parameter Real P_ven = 5.0 "Central venous pressure [mmHg]";

  // Respiratory parameters (Lung FMA:7195)
  parameter Real V_alv = 2.5 "Alveolar gas volume [L]";
  parameter Real PiO2 = 149.0 "Inspired oxygen partial pressure [mmHg]";
  parameter Real VA = 5.2 "Alveolar ventilation [L/min]";
  parameter Real VO2 = 0.25 "Whole-body oxygen consumption [L/min]";
  parameter Real tau_resp = 0.25 "Respiratory gas mixing time constant [min]";

  // Thermoregulation parameters (Core + Skin FMA:7163)
  parameter Real C_core = 240.0 "Core thermal capacitance [kJ/K]";
  parameter Real M_basal = 0.085 "Basal metabolic heat generation [kW]";
  parameter Real G_skin = 0.012 "Core-to-skin thermal conductance [kW/K]";
  parameter Real T_skin = 33.0 "Mean skin temperature [degC]";

  // Physiological state variables
  Real P_art(start = 95.0) "Mean arterial pressure [mmHg]";
  Real PaO2(start = 98.0) "Arterial oxygen partial pressure [mmHg]";
  Real T_core(start = 37.0) "Core body temperature [degC]";

  // Algebraic outputs
  Real CO "Cardiac output [L/min]";
  Real SpO2 "Arterial oxygen saturation [%]";

equation
  CO = (HR * SV);
  der(P_art) = (CO - (P_art - P_ven) / R_sys) / C_art;
  der(PaO2) = (VA * (PiO2 - PaO2) - 863.0 * VO2) / (60.0 * V_alv * tau_resp);
  SpO2 = 100.0 * (PaO2 ^ 2.7) / (PaO2 ^ 2.7 + 26.8 ^ 2.7);
  der(T_core) = (60.0 / C_core) * (M_basal - G_skin * (T_core - T_skin));

  annotation(
    experiment(StartTime = 0, StopTime = 10),
    __modelscript(
      fmaIds = {"FMA:7088", "FMA:3734", "FMA:7195", "FMA:7163"},
      coordinateFrame = "threejs"
    )
  );
end WholeBodyPhysiology;
