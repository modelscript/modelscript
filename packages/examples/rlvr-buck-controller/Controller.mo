model Controller "Starter skeleton for DC-DC buck converter voltage controller"
  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";
  parameter Real Kp = 0.01 "Proportional gain (1/V)";
  input Real vRef "Reference output voltage (V)";
  input Real vMeas "Measured output voltage (V)";
  output Real duty "PWM duty cycle command [0.0, 0.95]";

  Real err "Voltage tracking error (V)";
equation
  // TODO: Replace with a well-damped closed-loop controller (e.g., PI + feedforward)
  err = vRef - vMeas;
  duty = min(0.95, max(0.0, Kp * err));
end Controller;
