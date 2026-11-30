model PublicTestbench "Nominal public closed-loop testbench for buck converter"
  parameter Real Vin = 48.0 "Input supply voltage (V)";
  parameter Real Vref = 12.0 "Reference output voltage (V)";
  parameter Real L = 0.00022 "Filter inductance (H)";
  parameter Real C = 0.001 "Filter capacitance (F)";
  parameter Real R_L = 0.35 "Inductor winding resistance (Ohm)";
  parameter Real R_load = 4.0 "Nominal load resistance (Ohm)";

  PublicPlant plant(Vin = Vin, Vref = Vref, L = L, C = C, R_L = R_L, R_load = R_load);
  Controller ctrl(Vin = Vin);
equation
  ctrl.vRef = Vref;
  ctrl.vMeas = plant.vOut;
  plant.duty = ctrl.duty;
  plant.iDisturb = 0.0;
  plant.vInRipple = 0.0;
end PublicTestbench;
