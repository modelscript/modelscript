model FedBatchBioreactor
  "Modelica continuous-time stirred-tank fed-batch bioreactor (R-201) with Monod/DO-limited growth, substrate feeding, and PI temperature control (TIC-201)"

  // Biokinetic & Mass-Transfer Parameters
  parameter Real mu_max = 0.45 "Maximum specific growth rate [1/h]";
  parameter Real Ks = 0.25 "Glucose Monod half-saturation constant [g/L]";
  parameter Real Ko = 0.0005 "Oxygen half-saturation constant [g/L]";
  parameter Real Yxs = 0.48 "Biomass-on-glucose yield [gDW/g]";
  parameter Real Ypx = 0.35 "Product-on-biomass growth-associated yield [g/gDW]";
  parameter Real ms = 0.03 "Maintenance substrate coefficient [g/(gDW*h)]";
  parameter Real qp_ng = 0.02 "Non-growth-associated product rate [g/(gDW*h)]";
  parameter Real Yxo = 1.15 "Biomass-on-oxygen yield [gDW/gO2]";
  parameter Real kla = 180.0 "Volumetric oxygen mass-transfer coefficient kLa [1/h]";
  parameter Real DO_sat = 0.0075 "Oxygen saturation concentration at 303.15 K [g/L]";

  // Operating & Fed-Batch Feed Parameters
  parameter Real S_feed = 200.0 "Concentrated glucose feed concentration [g/L]";
  parameter Real F_base = 0.08 "Baseline feed flowrate [L/h]";
  parameter Real k_feed = 0.04 "Exponential feed gain proportional to biomass [L/(gDW*h)]";
  parameter Real V_max = 250.0 "Maximum working bioreactor volume [L]";
  parameter Real T_feed = 298.15 "Feed stream temperature [K]";

  // Thermal & Jacket PI Controller (TIC-201 / E-201) Parameters
  parameter Real T_set = 303.15 "Fermentation temperature setpoint [K] (30 C)";
  parameter Real rho = 1015.0 "Broth density [g/L]";
  parameter Real cp = 4.184 "Broth specific heat capacity [J/(g*K)]";
  parameter Real dH_met = 14500.0 "Metabolic heat generation per g glucose consumed [J/g]";
  parameter Real Kp_T = 1800.0 "Proportional cooling gain [J/(h*K)]";
  parameter Real Ki_T = 320.0 "Integral cooling gain [J/(h^2*K)]";
  parameter Real Q_cool_max = 25000.0 "Maximum heat exchanger E-201 duty [J/h]";

  // State Variables
  Real V(start = 100.0, fixed = true) "Working liquid volume [L]";
  Real X(start = 0.50, fixed = true) "Biomass concentration [gDW/L]";
  Real S(start = 10.0, fixed = true) "Extracellular glucose concentration [g/L]";
  Real P(start = 0.0, fixed = true) "Extracellular product concentration [g/L]";
  Real DO(start = 0.0072, fixed = true) "Dissolved oxygen concentration [g/L]";
  Real T(start = 303.15, fixed = true) "Bioreactor broth temperature [K]";
  Real intErr_T(start = 0.0, fixed = true) "PI temperature integral error [K*h]";

  // Algebraic & Control Variables
  Real F "Glucose feed flowrate [L/h]";
  Real D "Dilution rate F/V [1/h]";
  Real mu "Specific cell growth rate [1/h]";
  Real q_s "Specific glucose uptake rate [g/(gDW*h)]";
  Real q_p "Specific product formation rate [g/(gDW*h)]";
  Real q_O2 "Specific oxygen uptake rate [gO2/(gDW*h)]";
  Real Q_met "Total metabolic heat release [J/h]";
  Real Q_cool "Controlled cooling heat removal via E-201 [J/h]";

equation
  // Dual-substrate Monod kinetics (glucose + dissolved oxygen)
  mu = mu_max * (S / (Ks + max(S, 0.0))) * (DO / (Ko + max(DO, 0.0)));
  q_s = mu / Yxs + ms;
  q_p = Ypx * mu + qp_ng;
  q_O2 = mu / Yxo;

  // Volume-bounded fed-batch feed policy
  F = if V < V_max then F_base + k_feed * X else 0.0;
  D = F / max(V, 1e-6);

  // Metabolic heat generation & TIC-201 PI cooling jacket control
  Q_met = dH_met * q_s * X * V;
  Q_cool = min(Q_cool_max, max(0.0, Kp_T * (T - T_set) + Ki_T * intErr_T));

  // Macroscopic fed-batch mass and energy conservation ODEs
  der(V) = F;
  der(X) = (mu - D) * X;
  der(S) = D * (S_feed - S) - q_s * X;
  der(P) = q_p * X - D * P;
  der(DO) = kla * (DO_sat - DO) - q_O2 * X - D * DO;
  der(T) = (Q_met - Q_cool) / (rho * cp * V) + D * (T_feed - T);
  der(intErr_T) = T - T_set;
end FedBatchBioreactor;
