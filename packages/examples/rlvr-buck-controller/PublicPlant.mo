model PublicPlant "Averaged synchronous DC-DC buck converter plant"
  parameter Real Vin = 48.0 "Input supply voltage (V)";
  parameter Real Vref = 12.0 "Nominal reference output voltage (V)";
  parameter Real L = 0.00022 "Filter inductance (H)";
  parameter Real C = 0.001 "Filter capacitance (F)";
  parameter Real R_L = 0.35 "Inductor winding resistance (Ohm)";
  parameter Real R_load = 4.0 "Nominal load resistance (Ohm)";

  input Real duty "PWM duty cycle command [0.0, 0.95]";
  input Real iDisturb "External load current disturbance (A)";
  input Real vInRipple "Supply voltage ripple perturbation (V)";

  output Real vOut(start = Vref) "Output capacitor voltage (V)";
  Real iL(start = Vref / R_load) "Inductor current (A)";
  Real dClamped "Clamped duty cycle";
  Real iLoad "Total load current (A)";
equation
  dClamped = min(0.95, max(0.0, duty));
  iLoad = vOut / R_load + iDisturb;
  L * der(iL) = dClamped * (Vin + vInRipple) - iL * R_L - vOut;
  C * der(vOut) = iL - iLoad;
end PublicPlant;
