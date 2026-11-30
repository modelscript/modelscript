// HIDDEN EVALUATION HARNESS — Never exposed to the RLVR agent.
// Defines the cylindrical keep-out conduit obstacle along the mid-span centerline.

$fn = 48;

sensor_offset_mm = ${sensor_offset_mm};
obstacle_radius_mm = ${obstacle_radius_mm};

module keep_out_zone() {
    obstacle_x = sensor_offset_mm * 0.48;
    translate([obstacle_x, 0, -2])
        cylinder(h = 28, r = obstacle_radius_mm);
}

// Sealed evaluation checks: intersection() { bracket(); keep_out_zone(); } == empty_set
keep_out_zone();
