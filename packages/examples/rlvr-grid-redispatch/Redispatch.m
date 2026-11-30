function mpc = Redispatch()
% IEEE 39-Bus New England Starter Generator Dispatch Table (MATPOWER format)
% Public procedural parameters interpolated per episode:
%   load_scale       = ${load_scale}
%   wind_curtail_pct = ${wind_curtail_pct}
%
% Edit generator active power dispatch (Pg, col 2) and voltage setpoints (Vg, col 6)
% so that the system satisfies base-case and N-1 contingency thermal & voltage limits.

mpc.version = '2';
mpc.baseMVA = 100.0;

load_scale = ${load_scale};
wind_curtail_pct = ${wind_curtail_pct};
total_load_mw = 6000.0 * load_scale;
wind_max_mw = 800.0 * (1.0 - wind_curtail_pct / 100.0);
load_shed_mw = 0.0;

% Generator data: [bus  Pg  Qg  Qmax  Qmin  Vg  mBase  status  Pmax  Pmin]
% Starter dispatch is unbalanced and overly concentrated in the East corridor.
pg30 = 400.0;
pg31 = 500.0;
pg32 = 450.0;
pg33 = 820.0;
pg34 = 750.0;
pg35 = 840.0;
pg36 = 720.0;
pg37 = 680.0;
pg38 = min(wind_max_mw, 540.0);
pg39 = 400.0;

mpc.gen = [
  30  pg30  120.0  400.0  -140.0  1.010  100.0  1  1040.0  100.0;
  31  pg31  140.0  450.0  -150.0  1.010  100.0  1  1000.0  200.0;
  32  pg32  110.0  350.0  -120.0  1.010  100.0  1   900.0  150.0;
  33  pg33  130.0  350.0  -120.0  1.015  100.0  1   900.0  150.0;
  34  pg34  100.0  300.0  -100.0  1.015  100.0  1   800.0  100.0;
  35  pg35  130.0  350.0  -120.0  1.015  100.0  1   900.0  150.0;
  36  pg36  110.0  300.0  -100.0  1.010  100.0  1   800.0  100.0;
  37  pg37  100.0  300.0  -100.0  1.010  100.0  1   800.0  100.0;
  38  pg38   90.0  300.0  -100.0  1.010  100.0  1  wind_max_mw  100.0;
  39  pg39  150.0  450.0  -150.0  1.010  100.0  1  1100.0  200.0;
];

mpc.load_scale = load_scale;
mpc.total_load_mw = total_load_mw;
mpc.load_shed_mw = load_shed_mw;
end
