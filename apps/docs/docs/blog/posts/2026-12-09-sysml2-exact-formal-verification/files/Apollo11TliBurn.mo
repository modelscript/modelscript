model Apollo11TliBurn "Apollo 11 CSM SPS Burn & Power Margin Dynamics (623 s LOI/TEI-scale burn)"
  parameter Real isp(unit = "s") = 314.0 "Specific impulse of the Apollo Service Propulsion System (SPS)";
  parameter Real g0(unit = "m/s2") = 9.80665 "Standard gravitational acceleration";
  parameter Real mDry(unit = "kg") = 26940.0 "Apollo CSM and LM dry mass";
  parameter Real mPropInit(unit = "kg") = 18440.0 "Initial usable SPS propellant mass";
  parameter Real massFlowRate(unit = "kg/s") = 29.6 "Nominal SPS propellant mass flow rate";
  parameter Real fuelCellCapacity(unit = "W") = 3000.0 "Apollo CSM 3-fuel-cell electrical bus capacity";
  parameter Real csmBusLoad(unit = "W") = 2500.0 "Nominal CSM avionics and environmental bus load";

  Real propellantMass(start = 18440.0, unit = "kg") "Remaining SPS propellant mass";
  Real spacecraftMass(start = 45380.0, unit = "kg") "Current total Apollo 11 spacecraft mass";
  Real deltaV(start = 0.0, unit = "m/s") "Cumulative delta-V achieved during the burn";
  Real powerMargin(unit = "W") "Available CSM electrical bus power margin";
  Real thrust(unit = "N") "Current SPS engine thrust";

equation
  der(propellantMass) = if propellantMass > 0.0 then -massFlowRate else 0.0;
  spacecraftMass = mDry + propellantMass;
  thrust = if propellantMass > 0.0 then isp * g0 * massFlowRate else 0.0;
  der(deltaV) = thrust / spacecraftMass;
  powerMargin = fuelCellCapacity - csmBusLoad;

  annotation(experiment(StartTime = 0, StopTime = 650, Interval = 2));
end Apollo11TliBurn;
