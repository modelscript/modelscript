begin
  comment ALGOL 60 Euler Stepper;
  real y, dy, dt, t;
  integer n, i;
  y := 1.0;
  dt := 0.05;
  n := 20;
  for i := 1 step 1 until n do
  begin
    dy := -0.5 * y;
    y := y + dt * dy;
  end;
end
