function mpc = Redispatch()
% NEAR-MISS CHECK: Feasible Base-Case Dispatch that Overloads Under N-1 Contingency
% Satisfies power balance, generator limits, and base-case thermal/voltage limits,
% but concentrates dispatch in East & North-East thermal units (Buses 33-38),
% causing parallel corridor thermal overload (> 100% MVA) under hidden N-1 outage.

mpc.version = '2';
mpc.baseMVA = 100.0;

load_scale = ${load_scale};
wind_curtail_pct = ${wind_curtail_pct};
total_load_mw = 6000.0 * load_scale;
wind_max_mw = 800.0 * (1.0 - wind_curtail_pct / 100.0);
load_shed_mw = 0.0;

target_gen_mw = total_load_mw * 1.005;

% Heavily bias East/North-East generators while keeping base-case flows < 95% MVA
pg33 = min(880.0, target_gen_mw * 0.138);
pg34 = min(780.0, target_gen_mw * 0.125);
pg35 = min(880.0, target_gen_mw * 0.138);
pg36 = min(780.0, target_gen_mw * 0.118);
pg37 = min(780.0, target_gen_mw * 0.118);
pg38 = min(wind_max_mw * 0.98, target_gen_mw * 0.105);

rem_west_mw = target_gen_mw - (pg33 + pg34 + pg35 + pg36 + pg37 + pg38);
pg30 = max(120.0, rem_west_mw * 0.24);
pg31 = max(210.0, rem_west_mw * 0.28);
pg32 = max(160.0, rem_west_mw * 0.22);
pg39 = max(210.0, rem_west_mw - (pg30 + pg31 + pg32));

mpc.gen = [
  30  pg30  110.0  400.0  -140.0  1.005  100.0  1  1040.0  100.0;
  31  pg31  130.0  450.0  -150.0  1.005  100.0  1  1000.0  200.0;
  32  pg32  100.0  350.0  -120.0  1.005  100.0  1   900.0  150.0;
  33  pg33  130.0  350.0  -120.0  1.015  100.0  1   900.0  150.0;
  34  pg34  110.0  300.0  -100.0  1.015  100.0  1   800.0  100.0;
  35  pg35  130.0  350.0  -120.0  1.015  100.0  1   900.0  150.0;
  36  pg36  115.0  300.0  -100.0  1.015  100.0  1   800.0  100.0;
  37  pg37  115.0  300.0  -100.0  1.015  100.0  1   800.0  100.0;
  38  pg38   95.0  300.0  -100.0  1.015  100.0  1  wind_max_mw  100.0;
  39  pg39  140.0  450.0  -150.0  1.005  100.0  1  1100.0  200.0;
];

mpc.load_scale = load_scale;
mpc.total_load_mw = total_load_mw;
mpc.load_shed_mw = load_shed_mw;
end
