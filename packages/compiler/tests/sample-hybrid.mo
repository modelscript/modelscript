model HybridOsc
  parameter Real rate = 1.0;
  Real x(start = 1.0);
  Real y;
initial equation
  x = 1.0;
equation
  der(x) = -rate * x;
  y = if time >= 0.1 then x + 1.0 else x;
  when time >= 0.25 then
    reinit(x, 2.0);
  end when;
  assert(x >= 0.0, "x must stay non-negative");
end HybridOsc;
