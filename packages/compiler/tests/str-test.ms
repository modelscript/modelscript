@external("env", "host_print")
declare function host_print(ptr: usize, len: i32): void;

export function main(): i32 {
  let msg: usize = "Hello from .ms!";
  host_print(msg, 15);
  return 0;
}
