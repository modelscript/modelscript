-- Ada 95 Avionics Attitude Filter
package body IMU_Filter is
  Alpha : constant Float := 0.98;
  Dt    : constant Float := 0.01;
  Pitch : Float := 0.0;
  procedure Update (Gyro_Rate : in Float; Accel_Angle : in Float) is
  begin
    Pitch := Alpha * (Pitch + Gyro_Rate * Dt) + (1.0 - Alpha) * Accel_Angle;
  end Update;
end IMU_Filter;
