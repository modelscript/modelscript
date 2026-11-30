// NEAR-MISS CHECK — Valid single-manifold bracket with M4 holes and sensor boss,
// but its straight central cantilever spine runs directly through the hidden keep-out zone.

$fn = 48;

bolt_span_mm = ${bolt_span_mm};
sensor_offset_mm = ${sensor_offset_mm};
max_volume_cm3 = ${max_volume_cm3};

flange_t = 6.0;
flange_h = 20.0;
flange_w = bolt_span_mm + 16.0;
bolt_d = 4.4;

spine_w = 10.0;
spine_h = 8.0;
rail_inner_y = 0.0; // Encroaches directly on y = 0 keep-out conduit!

boss_od = 16.0;
boss_bore_d = 5.4;
boss_h = 10.0;

module near_miss_bracket() {
    difference() {
        union() {
            // Bulkhead flange
            translate([0, -flange_w / 2, 0])
                cube([flange_t, flange_w, flange_h]);

            // Straight central beam directly through (sensor_offset_mm * 0.48, 0)
            translate([flange_t - 0.5, -spine_w / 2, 0])
                cube([sensor_offset_mm - flange_t + 1.0, spine_w, spine_h]);

            // Sensor mounting boss
            translate([sensor_offset_mm, 0, 0])
                cylinder(h = boss_h, d = boss_od);
        }

        // M4 through-holes at y = +/- bolt_span_mm / 2
        for (sy = [-1, 1]) {
            translate([-1, sy * (bolt_span_mm / 2), flange_h / 2])
                rotate([0, 90, 0])
                    cylinder(h = flange_t + 2, d = bolt_d);
        }

        // Sensor bore
        translate([sensor_offset_mm, 0, -1])
            cylinder(h = boss_h + 2, d = boss_bore_d);
    }
}

near_miss_bracket();
