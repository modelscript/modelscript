package SystemModel {
  part def Vehicle;
  part def Airframe :> Vehicle {
    readonly attribute mass : Real = 12.0;
    readonly attribute thrust : Real = 24.0;
    attribute accel : Real = 2.0;
    constraint { accel == thrust / mass; }
  }
}
