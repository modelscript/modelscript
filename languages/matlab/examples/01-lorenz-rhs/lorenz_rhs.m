% Classic MATLAB Lorenz ODE Right-Hand Side
function dxdt = lorenz_rhs(t, x)
  sigma = 10.0;
  rho = 28.0;
  beta = 2.6667;
  dx = sigma * (x2 - x1);
  dy = x1 * (rho - x3) - x2;
  dz = x1 * x2 - beta * x3;
  dxdt = [dx; dy; dz];
end
