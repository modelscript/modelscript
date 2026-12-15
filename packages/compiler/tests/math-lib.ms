fn helper(): i32 {
  return 2;
}

export fn mul2(x: i32): i32 {
  return x * helper();
}
