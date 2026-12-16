connector Pin
  Real v;
  flow Real i;
end Pin;

partial model TwoPin
  Pin p;
  Pin n;
end TwoPin;

model Plant
  extends TwoPin;
  parameter Real gain = 2.0;
  Real x(start = 1.0);
equation
  p.v = x;
  n.v = 0.0;
  p.i = x;
  p.i + n.i = 0.0;
  der(x) = -gain * x;
end Plant;
