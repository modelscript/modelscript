model Controller "Gold reference PI + feedforward buck converter voltage regulator"
  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";
  parameter Real Kp = 0.06 "Proportional gain (1/V)";
  parameter Real Ki = 55.0 "Integral gain (1/(V*s))";

  input Real vRef "Reference output voltage (V)";
  input Real vMeas "Measured output voltage (V)";
  output Real duty "PWM duty cycle command [0.0, 0.95]";

  Real err "Voltage tracking error (V)";
  Real xInt(start = 0.0) "Integral error state (V*s)";
  Real uFf "Nominal duty feedforward";
  Real uRaw "Unclamped duty cycle command";
equation
  err = vRef - vMeas;
  der(xInt) = err;
  uFf = vRef / Vin;
  uRaw = uFf + Kp * err + Ki * xInt;
  duty = min(0.95, max(0.0, uRaw));
end Controller;
