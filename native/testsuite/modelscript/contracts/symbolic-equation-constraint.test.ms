// SPDX-License-Identifier: AGPL-3.0-or-later
entity ThermalPlant {
  m: f64;
  T: f64;
  u: f64;
  T_max: f64;

  require {
    m > 0.0;
    T_max > 0.0;
  }

  equation {
    T = u / m;
  }

  constraint {
    T <= T_max;
    u >= 0.0;
  }

  minimize {
    u * u;
  }
}

export function test_symbolic_equation_constraint(): i32 {
  return 0;
}
