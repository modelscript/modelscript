meta Model {
  version: i32 = 1;
  require {
    version > 0;
  }
}

Model TwoPin {
  p_v: f64 = 0.0;
  n_v: f64 = 0.0;
  p_i: f64 = 0.0;
  n_i: f64 = 0.0;
  equation {
    p_i + n_i = 0.0;
  }
}

Model Resistor : TwoPin {
  R: f64 = 100.0;
  require {
    R > 0.0;
  }
  equation {
    p_v - n_v = R * p_i;
  }
}

export function main(): i32 {
  return 0;
}
