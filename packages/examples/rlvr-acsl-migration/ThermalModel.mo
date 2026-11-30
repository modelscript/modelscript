model ThermalModel "Migrated lumped-capacitance thermal node (from LegacyThermal.csl)"
  parameter Real C(unit = "J/K") = ${thermal_cap} "Thermal capacitance";
  parameter Real G(unit = "W/K") = ${conductance} "Thermal conductance to ambient";
  parameter Real T0(unit = "K") = 300.0 "Initial node temperature";

  input Real Q_in(unit = "W") = 250.0 "Applied thermal power";
  input Real T_amb(unit = "K") = 295.0 "Ambient sink temperature";

  Real T(unit = "K", start = T0, fixed = true) "Lumped node temperature";
  Real Q_loss(unit = "W") "Conductive heat loss to ambient";
  Real E_stored(unit = "J") "Stored thermal energy relative to T0";

equation
  // TODO: Translate the ACSL DERIVATIVE / INTEG energy balance from LegacyThermal.csl
  // into acausal Modelica differential and algebraic equations.
  C * der(T) = 0.0;
  Q_loss = 0.0;
  E_stored = 0.0;
end ThermalModel;
