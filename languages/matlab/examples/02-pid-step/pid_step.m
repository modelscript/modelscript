% Classic Control System Script
wn = 4.0;
zeta = 0.5;
kp = 1.8;
dt = 0.01;
y = 0.0;
for k = 1:100
  u = kp * (1.0 - y);
  y = y + dt * u;
end
