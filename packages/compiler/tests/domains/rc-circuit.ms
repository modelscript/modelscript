meta Model {
  version: i32 = 1;
}

Model RCCircuit {
  V_in: f64 = 5.0;
  R: f64 = 1000.0;
  C: f64 = 0.001;
  v_C: f64 = 0.0;
  v_R: f64 = 0.0;
  i_R: f64 = 0.0;

  require {
    R > 0.0;
    C > 0.0;
  }

  equation {
    v_R = V_in - v_C;
    i_R = v_R / R;
    der(v_C) = i_R / C;
  }
}

Model ConnectedRC {
  V_in: f64 = 5.0;
  R: f64 = 1000.0;
  C: f64 = 0.001;
  src_p: f64 = 0.0;
  r_p: f64 = 0.0;
  r_n: f64 = 0.0;
  c_p: f64 = 0.0;
  src_p_v: f64 = 5.0; src_p_i: f64 = 0.0;
  r_p_v: f64 = 0.0;   r_p_i: f64 = 0.0;
  r_n_v: f64 = 0.0;   r_n_i: f64 = 0.0;
  c_p_v: f64 = 0.0;   c_p_i: f64 = 0.0;

  equation {
    src_p_v = V_in;
    r_p_v - r_n_v = R * r_p_i;
    r_p_i + r_n_i = 0.0;
    der(c_p_v) = c_p_i / C;
    connect(src_p, r_p);
    connect(r_n, c_p);
  }
}

Model VoltageSource {
  V_in: f64 = 5.0;
  p_v: f64 = 5.0;
  p_i: f64 = 0.0;
  equation {
    p_v = V_in;
  }
}

Model Resistor {
  R: f64 = 1000.0;
  p_v: f64 = 0.0; p_i: f64 = 0.0;
  n_v: f64 = 0.0; n_i: f64 = 0.0;
  equation {
    p_v - n_v = R * p_i;
    p_i + n_i = 0.0;
  }
}

Model Capacitor {
  C: f64 = 0.001;
  p_v: f64 = 0.0;
  p_i: f64 = 0.0;
  equation {
    der(p_v) = p_i / C;
  }
}

Model HierarchicalRC {
  src: VoltageSource;
  r1: Resistor;
  c1: Capacitor;
  equation {
    connect(src.p, r1.p);
    connect(r1.n, c1.p);
  }
}

Model HierarchicalRCOverride {
  src: VoltageSource;
  r1: Resistor { R: 500.0 };
  c1: Capacitor;
  equation {
    connect(src.p, r1.p);
    connect(r1.n, c1.p);
  }
}

export function main(): i32 {
  return 0;
}
