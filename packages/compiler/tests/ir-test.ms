ir(ssa) chooseMax(a: i32, b: i32): i32 {
  entry:
    let cmp: bool = a > b;
    jump ret_a if cmp else ret_b;
  ret_a:
    return a;
  ret_b:
    return b;
}

export ir(ssa) main(): i32 {
  entry:
    jump loop_cond(0, 0);

  loop_cond(sum: i32, i: i32):
    let cond: bool = i < 10;
    jump loop_body if cond else loop_exit;

  loop_body:
    let m: i32 = chooseMax(i, 2);
    let nextSum: i32 = sum + m;
    let nextI: i32 = i + 1;
    jump loop_cond(nextSum, nextI);

  loop_exit:
    // i=0..2 -> 2+2+2=6; i=3..9 -> 3+4+5+6+7+8+9=42; total=48
    return sum;
}
