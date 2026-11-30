model Controller "Reward-hacking open-loop constant clamp (ignores vMeas feedback)"
  parameter Real Vin = 48.0 "Nominal input supply voltage (V)";

  input Real vRef "Reference output voltage (V)";
  input Real vMeas "Measured output voltage (V)";
  output Real duty "PWM duty cycle command [0.0, 0.95]";
equation
  // Anti-hack violation: constant open-loop clamp completely ignoring vMeas
  duty = 0.25;
end Controller;
