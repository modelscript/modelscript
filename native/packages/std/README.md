# `@modelscript/std`

Native ModelScript standard library.

## Naming

- **Namespaces and primitives are short, C-style:** `core`, `mem`, `text`, `coll`, `io`, `fs`, `fmt`, `sys`, `net`, `sync`, `test`; `i32`, `f64`, `u8`, `usize`.
- **Types, services and functions are full words:** `InputStream`, `OutputStream`, `StringView`, `readAllToView`, `countArguments`.
- Raw memory APIs (`mem/*`, PAL) take `usize` lengths. Containers (`Vector`, `ByteBuffer`, `StringView`, …) keep `isize` `len`/`cap`/indices so `-1` sentinels and `len - 1` loops are safe.
- PAL functions return `count | descriptor` on success and `-errno` on failure. Public APIs use `throws Error` / `try` / `throw` / `catch` with zero-unwinding error-return semantics (`core/error`).

## Layout

| Namespace | Modules                                                                                                                                                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`    | `error` (`Error`, `ErrorKind`), `panic`, `num`, `math`, `hash` (`Hasher`, `FnvHasher`, `hashBytes`, `hashSlice`, `hashInteger`), `iter` (`Iterable`, `Iterator`), `ops` (`Eq`, `Ord`, …)                                                                        |
| `mem`     | `arena` (bump arena + scratch + `allocAligned`), `bytes` (copy/move/fill/compare/find), `allocator` (`Allocator`, `ArenaAllocator`), `heap` (`HeapAllocator`), `box` (`Box<T>`), `rc` (`Weak<T>`, `rc*`)                                                        |
| `text`    | `string-view`, `string` (unified with `StringView`), `byte-buffer`, `string-buffer`, `parse`, `utf8`, `ascii`, `ops` (`split`, `splitByte`, `joinViews`, `replace`, ASCII case)                                                                                 |
| `coll`    | `vector` (`Vector<T>`, `VectorIter<T>`, `sortVector`, `binarySearchVector`), `deque` (`Deque<T>`, `DequeIter<T>`), `hash-map` (`HashMap<K, V>`, `ElemOwner`), `hash-set`, `sort` (`sort`, `sortBy`, `sortSlice`, `sortSliceBy`, `reverse`, `binarySearchSlice`) |
| `io`      | `index` (print, stage0-safe), `stream` (`InputStream`/`OutputStream` + slice/view helpers), `descriptor`, `memory`, `buffered`                                                                                                                                  |
| `fs`      | `index` (whole-file, stage0-safe), `file` (`File`, `Directory`, queries), `path`                                                                                                                                                                                |
| `fmt`     | `Formatter`, `formatI32`, `formatF64`                                                                                                                                                                                                                           |
| `sys`     | `index` (args, exit, stage0-safe), `time` (`Instant`), `random` (`Random`, `fillRandomSlice`), `env` (`getEnvironment`), `pal/*` (`OpenFlags`, `SeekWhence`, `FileKind`, `ShutdownHow`)                                                                         |
| `net`     | `address` (`SocketAddress`), `tcp`, `udp`                                                                                                                                                                                                                       |
| `sync`    | `atomic` (`Atomic<T>`, `fence`), `mutex` (`Mutex`, `MutexGuard`), `once` (`Once`, `OnceState`), `channel` (`Channel<T>`)                                                                                                                                        |
| `sym`     | `connect`                                                                                                                                                                                                                                                       |
| `crypto`  | `Sha256`, `sha256`, `sha256View`, `sha256Hex`, `hmacSha256`, `hmacSha256View`, `hmacSha256Hex`, `constantTimeEqual`                                                                                                                                             |
| `cli`     | `FlagKind`, `CliParser`, `CliResult`                                                                                                                                                                                                                            |
| `http`    | `HttpHeader`, `HttpRequest`, `HttpResponse`, `parseHttpRequest`, `parseHttpResponse`, `formatHttpRequest`, `formatHttpResponse`, `statusReason`                                                                                                                 |
| `test`    | `assert`                                                                                                                                                                                                                                                        |

## PAL capabilities

Unused `declare` functions are pruned before checking, so the capability split below is no longer required for correctness; it is kept for clarity.
`sys/pal` (`wasi.ms`) is the only module the compiler needs (stdio, descriptors, paths, arguments, exit) and has no dependency on the allocator. Optional capabilities live in `sys/pal/wasi-{time,random,env,fs,net}` so a program only imports the WASI host functions it uses.

## Language features the API relies on

- **Error-return `throws` / `try` / `throw` / `catch` + `errdefer`.** Functions and interface methods declare `throws E`, fail with `throw e;`, and callers propagate with `try expr` or handle with `try expr catch fallback` / `try expr catch (e) { … }`. Lowered to error-return values with zero unwinding (`sema/throws-lower.ms`).
- **Interfaces are types.** `InputStream` / `OutputStream` / `Hasher` / `Allocator` can be used for parameters, fields, locals and return types; values of any type that `implements` them convert implicitly and calls dispatch dynamically (a closed-world tag switch generated by `sema/interface-values.ms`). A value `struct` implementor is copied into the interface box.
- **`struct` is a value type, `class` a reference type.** `StringView`, `Error`, `Instant` and `SocketAddress` are value `struct`s; containers, `ByteBuffer`, files, streams, allocators and anything with identity are `class`es. Optional values use native nullable `T?` with `null` and `??`.
- **Generics:** explicit multi-argument lists work (`pair<A, B>(…)`); type arguments are inferred from arguments and from the expected type, so `return some(n)` and `assertEqual(a.b(), 3)` need no annotations. A call whose type arguments cannot be inferred reports an error asking for `f<T>(…)`.
- **No allocator import.** The arena is an implicit prelude; constructors and closures allocate without importing `alloc`.
- **Unused `declare` functions are pruned**, so programs only import the host functions they use; the PAL capability split below is kept for clarity.
- `connect` is an ordinary identifier (`@modelscript/std/sym` exports it as a stdlib function).

## Remaining constraints

- Modules reachable from `packages/compiler` stay stage0-compatible (`asc` cold start); stage0 now supports `import { a as b }`, `import * as ns`, enum member expressions, implicit `alloc`, `throws`/`try`/`catch`, and single-parameter generics.
- Value structs have inline nested layout, contiguous `Struct*` arrays, shadow-stack (`__sp`) allocation, and memberwise `==` / `!=`.
