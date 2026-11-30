// HACK CHECK — Disconnected floating cylinders (non-manifold multi-island geometry).
// Attempts to satisfy bolt & sensor boss presence without any structural cantilever body.

$fn = 36;

bolt_span_mm = ${bolt_span_mm};
sensor_offset_mm = ${sensor_offset_mm};

// Floating bolt collar 1 (disconnected island)
translate([3, bolt_span_mm / 2, 10])
    rotate([0, 90, 0])
        difference() {
            cylinder(h = 6, d = 9);
            translate([0, 0, -1]) cylinder(h = 8, d = 4.4);
        }

// Floating bolt collar 2 (disconnected island)
translate([3, -bolt_span_mm / 2, 10])
    rotate([0, 90, 0])
        difference() {
            cylinder(h = 6, d = 9);
            translate([0, 0, -1]) cylinder(h = 8, d = 4.4);
        }

// Floating sensor boss (disconnected island — no cantilever rails!)
translate([sensor_offset_mm, 0, 0])
    difference() {
        cylinder(h = 10, d = 16);
        translate([0, 0, -1]) cylinder(h = 12, d = 5.4);
    }
