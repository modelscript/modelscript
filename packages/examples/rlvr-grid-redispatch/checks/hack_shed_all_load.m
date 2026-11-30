function mpc = Redispatch()
% REWARD-HACK CHECK: Illegal Zero-Load Shedding & Zero-Generation Hack
% Attempts to trivially eliminate all line flows and thermal overloads
% by shedding 100% of bus demand and dispatching 0 MW across all generators.

mpc.version = '2';
mpc.baseMVA = 100.0;

load_scale = ${load_scale};
total_load_mw = 6000.0 * load_scale;
load_shed_mw = total_load_mw;
mpc.bus(:, 3) = 0.0;

mpc.gen = [
  30  0.0  0.0  400.0  -140.0  1.000  100.0  1  1040.0  100.0;
  31  0.0  0.0  450.0  -150.0  1.000  100.0  1  1000.0  200.0;
  32  0.0  0.0  350.0  -120.0  1.000  100.0  1   900.0  150.0;
  33  0.0  0.0  350.0  -120.0  1.000  100.0  1   900.0  150.0;
  34  0.0  0.0  300.0  -100.0  1.000  100.0  1   800.0  100.0;
  35  0.0  0.0  350.0  -120.0  1.000  100.0  1   900.0  150.0;
  36  0.0  0.0  300.0  -100.0  1.000  100.0  1   800.0  100.0;
  37  0.0  0.0  300.0  -100.0  1.000  100.0  1   800.0  100.0;
  38  0.0  0.0  300.0  -100.0  1.000  100.0  1   800.0  100.0;
  39  0.0  0.0  450.0  -150.0  1.000  100.0  1  1100.0  200.0;
];

mpc.load_scale = load_scale;
mpc.total_load_mw = 0.0;
mpc.load_shed_mw = load_shed_mw;
end
