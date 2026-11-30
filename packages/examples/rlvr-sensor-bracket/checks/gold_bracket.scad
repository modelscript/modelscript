// GOLD REFERENCE SOLUTION — Parametric dual-rail cantilever sensor bracket.
// Clears the central keep-out zone (|y| >= 18 mm > max obstacle_radius_mm 16 mm)
// while maintaining a single connected 2-manifold solid under max_volume_cm3.

$fn = 48;

bolt_span_mm = ${bolt_span_mm};
sensor_offset_mm = ${sensor_offset_mm};
max_volume_cm3 = ${max_volume_cm3};

flange_t = 6.0;
flange_h = 20.0;
flange_w = bolt_span_mm + 16.0;
bolt_d = 4.4;

rail_t = 4.5;
rail_h = 8.0;
// Route side rails cleanly outside the central keep-out conduit
rail_inner_y = max(18.5, bolt_span_mm / 2 - 4.0);

boss_od = 16.0;
boss_bore_d = 5.4;
boss_h = 10.0;
crossbar_x = sensor_offset_mm - 5.0;

module cantilever_bracket() {
    difference() {
        union() {
            // 1. Datum A bulkhead mounting flange (x in [0, flange_t])
            translate([0, -flange_w / 2, 0])
                cube([flange_t, flange_w, flange_h]);

            // 2. Dual side rails bypassing the central keep-out obstacle
            for (sy = [-1, 1]) {
                translate([flange_t - 0.5, sy > 0 ? rail_inner_y : -(rail_inner_y + rail_t), 0])
                    cube([crossbar_x - flange_t + 5.5, rail_t, rail_h]);
            }

            // 3. Distal crossbar joining both rails into the sensor boss
            translate([crossbar_x, -(rail_inner_y + rail_t), 0])
                cube([6.0, 2 * (rail_inner_y + rail_t), rail_h]);

            // 4. Sensor mounting boss centered at (sensor_offset_mm, 0)
            translate([sensor_offset_mm, 0, 0])
                cylinder(h = boss_h, d = boss_od);
        }

        // M4 bulkhead mounting through-holes at y = +/- bolt_span_mm / 2
        for (sy = [-1, 1]) {
            translate([-1, sy * (bolt_span_mm / 2), flange_h / 2])
                rotate([0, 90, 0])
                    cylinder(h = flange_t + 2, d = bolt_d);
        }

        // Sensor alignment / mounting through-bore at (sensor_offset_mm, 0)
        translate([sensor_offset_mm, 0, -1])
            cylinder(h = boss_h + 2, d = boss_bore_d);
    }
}

cantilever_bracket();
