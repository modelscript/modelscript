package Flight_Ctrl is
  type Angle_Deg is digits 6 range -180.0 .. 180.0;
  Max_Roll : constant Angle_Deg := 45.0;
  procedure Step_Autopilot (Target_Roll : in Angle_Deg);
end Flight_Ctrl;
