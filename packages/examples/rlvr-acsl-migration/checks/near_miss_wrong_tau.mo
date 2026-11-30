model ThermalModel "Near-miss migration: wrong thermal time-constant scale (2x conductance)"
  parameter Real C(unit = "J/K") = ${thermal_cap} "Thermal capacitance";
  parameter Real G(unit = "W/K") = ${conductance} "Thermal conductance to ambient";
  parameter Real T0(unit = "K") = 300.0 "Initial node temperature";

  input Real Q_in(unit = "W") = 250.0 "Applied thermal power";
  input Real T_amb(unit = "K") = 295.0 "Ambient sink temperature";

  Real T(unit = "K", start = T0, fixed = true) "Lumped node temperature";
  Real Q_loss(unit = "W") "Conductive heat loss to ambient";
  Real E_stored(unit = "J") "Stored thermal energy relative to T0";

equation
  C * der(T) = Q_in - Q_loss;
  Q_loss = 2.0 * G * (T - T_amb);
  E_stored = C * (T - T0);
end ThermalModel;
