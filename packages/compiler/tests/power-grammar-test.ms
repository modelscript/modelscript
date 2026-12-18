meta Case {
  base_mva: f64 = 100.0;
}

Case PowerGrid {
  table Bus(id, kv, vm, va) {
    101, 230kV, 1.04pu, 0.0deg;
    102, 230kV, 1.02pu, -2.1deg;
  }

  z_line: f64 = 0.01 + 0.1j;
  dt: f64 = 50us;

  equation {
    let local_dt: f64 = 50us;
    dt = local_dt;
    connect(Bus[101], Bus[102], Bus[101]);
  }
}

export function main(): i32 {
  return 0;
}
