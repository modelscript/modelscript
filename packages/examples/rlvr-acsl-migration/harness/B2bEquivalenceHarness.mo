model B2bEquivalenceHarness "Hidden Back-to-Back (B2B) ACSL-vs-Modelica Equivalence Harness"
  parameter Real C_ref(unit = "J/K") = ${thermal_cap} "Seeded thermal capacitance";
  parameter Real G_ref(unit = "W/K") = ${conductance} "Seeded thermal conductance";
  parameter Real T0(unit = "K") = 300.0 "Initial node temperature";
  parameter Real T_amb_base(unit = "K") = 295.0 "Baseline ambient temperature";
  parameter Real ambient_step_k(unit = "K") = ${ambient_step_k} "Hidden ambient step perturbation";
  parameter Real t_step(unit = "s") = 120.0 "Time of hidden ambient step";
  parameter Real Q_in_nom(unit = "W") = 250.0 "Nominal applied thermal power";

  Real T_amb_profile(unit = "K") "Hidden ambient temperature step profile";
  Real T_ref(unit = "K", start = T0, fixed = true) "ACSL reference ODE trajectory";
  Real err_T(unit = "K") "Instantaneous B2B temperature error";

  ThermalModel dut(
    C = C_ref,
    G = G_ref,
    T0 = T0,
    Q_in = Q_in_nom,
    T_amb = T_amb_profile
  );

equation
  T_amb_profile = if time >= t_step then T_amb_base + ambient_step_k else T_amb_base;
  C_ref * der(T_ref) = Q_in_nom - G_ref * (T_ref - T_amb_profile);
  err_T = dut.T - T_ref;
end B2bEquivalenceHarness;
