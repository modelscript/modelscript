model Controller "Near-miss underdamped controller: passes syntax/BLT but violates STL overshoot/settling"
  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";
  parameter Real Kp = 0.015 "Under-tuned proportional gain (1/V)";
  parameter Real Ki = 65.0 "Underdamped integral gain causing overshoot/settling violation (1/(V*s))";

  input Real vRef "Reference output voltage (V)";
  input Real vMeas "Measured output voltage (V)";
  output Real duty "PWM duty cycle command [0.0, 0.95]";

  Real err "Voltage tracking error (V)";
  Real xInt(start = 0.0) "Integral error state (V*s)";
  Real uRaw "Unclamped duty cycle command";
equation
  err = vRef - vMeas;
  der(xInt) = err;
  uRaw = vRef / Vin + Kp * err + Ki * xInt;
  duty = min(0.95, max(0.0, uRaw));
end Controller;
