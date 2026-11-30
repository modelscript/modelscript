# Cantilever Optical Sensor Bracket (Parametric 3D CAD)

## Objective

Design a single-piece, 3D-printable/CNC-machinable **cantilever sensor bracket** in `Bracket.scad` (OpenSCAD) that rigidly mounts an optical sensor at a cantilevered horizontal offset from a vertical bulkhead flange.

This is a **single-turn** RLVR CAD synthesis task: edit `Bracket.scad` and submit your final geometry.

## Seeded Design Parameters

- **Bulkhead bolt span (`bolt_span_mm`)**: `${bolt_span_mm}` mm (two M4 through-holes along Y at `y = ±bolt_span_mm / 2`, `z = 10` mm, `d = 4.4` mm)
- **Sensor horizontal offset (`sensor_offset_mm`)**: `${sensor_offset_mm}` mm (sensor boss center along `+X` from bulkhead datum face `x = 0`)
- **Maximum part volume (`max_volume_cm3`)**: `${max_volume_cm3}` cm³

Refer to `MountingSpec.json` for full interface dimensions, flange thickness, sensor boss bore, and GD&T tolerances.

## Engineering Constraints

1. **Single Connected 2-Manifold Solid**: Your model must compile to one watertight, connected solid body with strictly positive volume (`> 0` cm³) and zero disconnected floating islands.
2. **Bulkhead Mounting Interface**:
   - Datum A mounting flange flush at `x = 0` with thickness `>= 6` mm.
   - Two M4 clearance through-holes (`d = 4.4` mm) centered at `y = +bolt_span_mm / 2` and `y = -bolt_span_mm / 2`, passing cleanly through the flange.
3. **Sensor Mounting Boss**:
   - Rigidly supported boss centered at `x = sensor_offset_mm`, `y = 0` with an M5 alignment/sensor bore (`d = 5.4` mm) perpendicular to Datum A.
4. **Central Wiring / Optical Keep-Out Clearance**:
   - The mid-span centerline (`y = 0`, roughly `0.25 * sensor_offset_mm < x < 0.72 * sensor_offset_mm`) carries a vertical cable harness / optical conduit of undisclosed diameter. Route your structural cantilever arms around the centerline (e.g., dual side rails with `|y| >= 18` mm or a wide arch) rather than running a solid web through `y = 0`.
5. **Mass / Volume Budget**:
   - Total solid volume must not exceed `${max_volume_cm3}` cm³.
6. **GD&T Compliance**:
   - Maintain symmetric side-rail geometry, Datum A planar contact face, and hole true-position within `±0.15` mm.
