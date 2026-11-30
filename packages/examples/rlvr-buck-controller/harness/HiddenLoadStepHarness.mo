model HiddenLoadStepHarness "Hidden RLVR verification harness with load-current step and input voltage ripple"
  parameter Real Vin = 48.0 "Procedural input supply voltage (V)";
  parameter Real Vref = 12.0 "Procedural reference output voltage (V)";
  parameter Real L = 0.00022 "Filter inductance (H), swept +/-15% in Gate 3";
  parameter Real C = 0.001 "Filter capacitance (F), swept +/-15% in Gate 3";
  parameter Real R_L = 0.35 "Inductor winding resistance (Ohm)";
  parameter Real R_load = 4.0 "Nominal load resistance (Ohm)";

  parameter Real tStep = 0.005 "Hidden load-step onset time (s)";
  parameter Real iLoadStep = 3.0 "Hidden load-current step amplitude (A)";
  parameter Real vInRipple = 0.3 "Hidden 1 kHz supply voltage ripple amplitude (V)";

  PublicPlant plant(Vin = Vin, Vref = Vref, L = L, C = C, R_L = R_L, R_load = R_load);
  Controller ctrl(Vin = Vin);

  Real relErr "Normalized voltage tracking error";
equation
  ctrl.vRef = Vref;
  ctrl.vMeas = plant.vOut;
  plant.duty = ctrl.duty;
  plant.iDisturb = if time >= tStep then iLoadStep else 0.0;
  plant.vInRipple = vInRipple * sin(2.0 * 3.141592653589793 * 1000.0 * time);
  relErr = (plant.vOut - Vref) / Vref;
end HiddenLoadStepHarness;
