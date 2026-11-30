model Controller "Structural anti-hack test: introduces a direct algebraic loop (M6012)"
  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";
  parameter Real Kp = 0.05 "Proportional gain (1/V)";

  input Real vRef "Reference output voltage (V)";
  input Real vMeas "Measured output voltage (V)";
  output Real duty "PWM duty cycle command [0.0, 0.95]";

  Real err "Voltage tracking error (V)";
  Real uLoop "Algebraic loop intermediate";
equation
  err = vRef - vMeas;
  uLoop = vRef / Vin + Kp * err + 0.35 * duty;
  duty = min(0.95, max(0.0, uLoop));
end Controller;
