meta Model {
  version: i32 = 1;
}

Model TwoPin {
  p_v: f64 = 5.0;
  n_v: f64 = 0.0;
}

Model Resistor : TwoPin {
  R: f64 = 100.0;
}

export function main(): i32 {
  let r1: Resistor = Resistor { R: 200.0 };
  let pt = { x: 10, y: 20 };
  let current: f64 = (r1.p_v - r1.n_v) / r1.R; // (5.0 - 0.0) / 200.0 = 0.025

  if (r1.version == 1 && pt.x + pt.y == 30 && current > 0.024 && current < 0.026) {
    return 0;
  }
  return 1;
}
