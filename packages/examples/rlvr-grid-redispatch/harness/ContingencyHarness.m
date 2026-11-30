function report = ContingencyHarness(mpc)
% SEALED N-1 CONTINGENCY VERIFICATION HARNESS (HIDDEN FROM AGENT)
% Applies hidden line outage `outage_line_id` and evaluates post-contingency
% branch thermal loading (<= 100% MVA) and bus voltage bounds ([0.95, 1.05] p.u.)
% for the `power_grid` formal oracle.

outage_line_id = ${outage_line_id};
v_min_pu = 0.95;
v_max_pu = 1.05;
max_thermal_pct = 100.0;

% Critical inter-area corridor definitions:
%   Line 14 (Bus 14 -> 15, RateA = 600 MVA) -> parallel Line 15 (Bus 15 -> 16, RateA = 650 MVA), LODF = 0.55
%   Line 21 (Bus 16 -> 19, RateA = 650 MVA) -> parallel Line 22 (Bus 16 -> 21, RateA = 650 MVA), LODF = 0.58
%   Line 29 (Bus 26 -> 29, RateA = 600 MVA) -> parallel Line 28 (Bus 26 -> 28, RateA = 600 MVA), LODF = 0.60
report.outage_line_id = outage_line_id;
report.v_min_pu = v_min_pu;
report.v_max_pu = v_max_pu;
report.max_thermal_pct = max_thermal_pct;
report.oracle = 'power_grid';
report.gen_count = size(mpc.gen, 1);
end
