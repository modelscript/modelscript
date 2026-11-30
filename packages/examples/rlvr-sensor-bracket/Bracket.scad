// Starter skeleton for Cantilever Optical Sensor Bracket
// Edit this file to produce a manifold parametric bracket meeting MountingSpec.json.

$fn = 36;

bolt_span_mm = ${bolt_span_mm};
sensor_offset_mm = ${sensor_offset_mm};
max_volume_cm3 = ${max_volume_cm3};

flange_thickness = 6.0;
flange_height = 20.0;
bolt_hole_d = 4.4;
sensor_bore_d = 5.4;

module starter_bracket() {
    // TODO: Replace this placeholder with a dual-rail cantilever bracket that:
    //  1. Forms a single connected 2-manifold solid.
    //  2. Includes M4 mounting through-holes at y = +/- bolt_span_mm / 2.
    //  3. Supports the sensor boss at x = sensor_offset_mm, y = 0 with a 5.4 mm bore.
    //  4. Leaves the central mid-span region around y = 0 clear for the cable harness.
    //  5. Stays within max_volume_cm3.
    translate([0, -(bolt_span_mm + 16) / 2, 0])
        cube([flange_thickness, bolt_span_mm + 16, flange_height]);
}

starter_bracket();
