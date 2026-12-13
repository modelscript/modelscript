// @msx-part: MinaretSeismicAnchor
// Seljuk Minaret Base Ring-Beam Tension Anchor & Tie-Plate (mm)
// Matches SteelTieBeam_B102 & Minaret_Seismic_Anchor_Plate in aleppo_great_mosque.ifc
$fn = 12;

tie_beam_web_depth = 350;
plate_width = 240;
plate_thickness = 16;
flange_width = 140;
flange_thickness = 18;
bolt_hole_d = 22.0;   // M20 austenitic 316L stainless stone-pin clearance (ISO 273)
bolt_pitch_x = 100;
bolt_pitch_y = 210;
edge_offset_x = 70;
edge_offset_y = 70;
rib_fillet = 4.0;

module anchor_bolt_hole(cx, cy, depth) {
  translate([cx, cy, -1])
    cylinder(r = bolt_hole_d / 2, h = depth + 2);
}

module minaret_seismic_anchor_plate() {
  difference() {
    union() {
      // Main tension anchor web plate (Datum A = Z=0 stone bedding face)
      tag_port("ring_tension_load", "mechanical_flange", [1, 0, 0])
        cube([plate_width, tie_beam_web_depth, plate_thickness]);

      // Pier bearing flange end-plate welded along X=0 (Datum B)
      tag_port("masonry_bearing", "fixed_support", [-1, 0, 0])
        translate([-flange_thickness, 0, -(flange_width - plate_thickness) / 2])
          cube([flange_thickness, tie_beam_web_depth, flange_width]);
    }

    // 2x2 M20 austenitic stainless post-tensioning rod bores
    for (ix = [0 : 1]) {
      for (iy = [0 : 1]) {
        anchor_bolt_hole(
          edge_offset_x + ix * bolt_pitch_x,
          edge_offset_y + iy * bolt_pitch_y,
          plate_thickness
        );
      }
    }
  }

  // Top & bottom stiffening ribs with 4 mm stress-relief fillet
  translate([0, 12, plate_thickness])
    cube([180, 14, 36]).fillet(rib_fillet);
  translate([0, tie_beam_web_depth - 26, plate_thickness])
    cube([180, 14, 36]).fillet(rib_fillet);
}

minaret_seismic_anchor_plate();
