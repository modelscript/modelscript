model CncMillingL0
  "L0 DAE model for Ti-6Al-4V 3-axis CNC finish milling using Kienzle cutting force and power equations"
  parameter Real spindleRpm = 4500 "Spindle speed [rpm]";
  parameter Real feedMmMin = 600 "Feed rate [mm/min]";
  parameter Real axialDepthMm = 1.2 "Axial depth of cut a_p [mm]";
  parameter Real radialDepthMm = 4.0 "Radial depth of cut a_e [mm]";
  parameter Real toolDiameterMm = 10.0 "End-mill diameter [mm]";
  parameter Integer flutes = 4 "Number of flutes";
  parameter Real kc11 = 4571.4 "Specific cutting force at h=1 mm for Ti-6Al-4V [N/mm^2]";
  parameter Real mc = 0.25 "Kienzle force exponent";
  parameter Real idlePowerKw = 1.6 "Spindle idle power [kW]";
  parameter Real pi = 3.141592653589793;

  Real feedPerToothMm "Feed per tooth f_z [mm/tooth]";
  Real cuttingSpeedMMin "Cutting speed v_c [m/min]";
  Real cuttingForceN "Kienzle tangential cutting force F_c [N]";
  Real cuttingPowerKw "Net cutting power P_c [kW]";
  Real totalPowerKw "Total spindle power P_tot [kW]";
  Real torqueNm "Spindle torque T [N*m]";
  Real mrrMm3Min "Material removal rate [mm^3/min]";
equation
  feedPerToothMm = feedMmMin / (spindleRpm * flutes);
  cuttingSpeedMMin = (pi * toolDiameterMm * spindleRpm) / 1000.0;
  cuttingForceN = kc11 * axialDepthMm * (feedPerToothMm ^ (1.0 - mc));
  cuttingPowerKw = (cuttingForceN * cuttingSpeedMMin) / 60000.0;
  totalPowerKw = idlePowerKw + cuttingPowerKw;
  torqueNm = (cuttingForceN * (toolDiameterMm / 2.0)) / 1000.0;
  mrrMm3Min = feedMmMin * axialDepthMm * radialDepthMm;
end CncMillingL0;
