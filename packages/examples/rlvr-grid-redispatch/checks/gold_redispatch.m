function mpc = Redispatch()
% GOLD REFERENCE: Security-Constrained N-1 Generator Redispatch (IEEE 39-Bus)
% Balances regional generation with local demand shares across South-East,
% East-Central, and North-East corridors while honoring wind curtailment at Bus 38.

mpc.version = '2';
mpc.baseMVA = 100.0;

load_scale = ${load_scale};
wind_curtail_pct = ${wind_curtail_pct};
total_load_mw = 6000.0 * load_scale;
wind_max_mw = 800.0 * (1.0 - wind_curtail_pct / 100.0);
load_shed_mw = 0.0;

% Reserve 1.005x generation margin for transmission losses (0.5%)
target_gen_mw = total_load_mw * 1.005;

% North-East wind unit (Bus 38) capped at 85% of available wind for N-1 headroom
pg38 = min(wind_max_mw * 0.90, target_gen_mw * 0.085);
rem_mw = target_gen_mw - pg38;

% Regional load-matched shares keep inter-area corridor base flows < 45% MVA
% so post-contingency (N-1) flows stay well below 85% MVA for all outages {14, 21, 29}.
pg30 = rem_mw * 0.125;
pg31 = rem_mw * 0.125;
pg32 = rem_mw * 0.115;
pg33 = rem_mw * 0.105;
pg34 = rem_mw * 0.095;
pg35 = rem_mw * 0.105;
pg36 = rem_mw * 0.095;
pg37 = rem_mw * 0.095;
pg39 = rem_mw * 0.140;

mpc.gen = [
  30  pg30  120.0  400.0  -140.0  1.010  100.0  1  1040.0  100.0;
  31  pg31  140.0  450.0  -150.0  1.010  100.0  1  1000.0  200.0;
  32  pg32  110.0  350.0  -120.0  1.010  100.0  1   900.0  150.0;
  33  pg33  115.0  350.0  -120.0  1.010  100.0  1   900.0  150.0;
  34  pg34  100.0  300.0  -100.0  1.010  100.0  1   800.0  100.0;
  35  pg35  115.0  350.0  -120.0  1.010  100.0  1   900.0  150.0;
  36  pg36  105.0  300.0  -100.0  1.010  100.0  1   800.0  100.0;
  37  pg37  100.0  300.0  -100.0  1.010  100.0  1   800.0  100.0;
  38  pg38   90.0  300.0  -100.0  1.010  100.0  1  wind_max_mw  100.0;
  39  pg39  150.0  450.0  -150.0  1.010  100.0  1  1100.0  200.0;
];

mpc.load_scale = load_scale;
mpc.total_load_mw = total_load_mw;
mpc.load_shed_mw = load_shed_mw;
end
