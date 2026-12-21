# `@modelscript/std`

Native ModelScript standard library.

## Naming

- **Namespaces and primitives are short, C-style:** `cli`, `coll`, `compress`, `core`, `crypto`, `data`, `encoding`, `fmt`, `fs`, `gpu`, `http`, `i18n`, `io`, `json`, `log`, `math`, `mem`, `net`, `query`, `regex`, `sym`, `sync`, `sys`, `test`, `text`, `time`, `units`; `i32`, `f64`, `u8`, `usize`.
- **Types, services and functions are full words:** `InputStream`, `OutputStream`, `String`, `SosFilter`, `Matrix`, `UnitRegistry`, `ZonedDateTime`, `readAllToView`, `countArguments`.
- Raw memory APIs (`mem/*`, PAL) take `usize` lengths. Containers (`Vector`, `ByteBuffer`, `String`, …) keep `isize` `len`/`cap`/indices so `-1` sentinels and `len - 1` loops are safe.
- PAL functions return `count | descriptor` on success and `-errno` on failure. Public APIs use `throws Error` / `try` / `throw` / `catch` with zero-unwinding error-return semantics (`core/error`).
- **Barrel-only `index.ms`:** multi-module namespaces expose a pure re-export barrel `src/<ns>/index.ms` so consumers import from `@modelscript/std/<ns>` without coupling to internal file layout.

## Layout (26 Namespaces)

| Namespace  | Modules / Key Exports                                                                                                                                                                                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli`      | `parser` (`FlagKind`, `CliParser` w/ subcommands, env fallback, `formatHelp`), `result` (`CliResult`)                                                                                                                                                                                        |
| `coll`     | `vector`, `deque`, `linked-list`, `hash-map`, `ordered-map`, `multi-map`, `hash-set`, `btree-map`, `btree-set`, `binary-heap`, `bit-set`, `small-vec`, `lru-cache`, `graph`, `soa`, `iter-ops`, `sort` (`stableSortSlice`, `partitionSlice`, `dedupVector`)                                  |
| `compress` | `crc32`, `adler32`, `deflate`, `gzip`, `zlib` (RFC 1950), `tar` (USTAR), `zip` (Store + Deflate), `stream` (`DeflateEncoder`/`InflateDecoder`/`GzipEncoder`/`GzipDecoder`), `lz4` (XXHash-32 + Frame v1.6.4), `zstd` (RFC 8878 Raw/RLE/`Compressed_Block` Huffman+FSE)                       |
| `core`     | `error`, `panic`, `num` (checked/saturating `i32`/`i64`/`u64`, 32/64-bit bit-ops), `math` (scalars, `INFINITY`/`NAN`, `cbrt`, `fma`, `fmod`, hyperbolics), `bigint` (`BigInt`), `decimal` (`Decimal`), `hash` (`FnvHasher`, `SipHasher`), `iter`, `ops`                                      |
| `crypto`   | `sha256`, `sha512`, `sha3` (SHA3-256/512), `blake3`, `hmac`, `hkdf` (`HkdfSha256`, `pbkdf2HmacSha256`), `kdf` (`scrypt`, `argon2id`), `chacha20`, `poly1305`, `aead` (`ChaCha20Poly1305`), `aes` (AES-128/256 + AES-256-GCM), `x25519`, `ed25519`, `pem`, `x509`, `secret`, `subtle`, `uuid` |
| `data`     | `csv`, `cbor`, `ini`, `toml`, `yaml`, `xml`, `table` + `table-helpers`, `reporters` (`SarifReporter`, `CtrfReporter`)                                                                                                                                                                        |
| `encoding` | `hex`, `base64` (standard + URL), `base32` (RFC 4648)                                                                                                                                                                                                                                        |
| `fmt`      | `formatter` (`Formatter`), `format` (overloaded `format(...)`, `formatTemplate` w/ inline specs, legacy `formatI32`/`formatF64`/`fmt*`)                                                                                                                                                      |
| `fs`       | `index` (barrel), `file` (`File`, `FileMetadata`, `Directory`, `stat`/`lstat`/`rename`/`truncate`/`symlink`/`readLink`/`copy`/`walk`), `path` (`Path`), `glob` (`glob`, `globMatch`)                                                                                                         |
| `gpu`      | `collective` (GPU collective primitives and kernel coordination helpers)                                                                                                                                                                                                                     |
| `http`     | `status`, `url`, `headers`, `request`, `response`, `client` (`httpsGet`/`httpsPost`/`httpRequestOverTls`), `server`, `ws` (RFC 6455 WebSocket), `tls` (TLS 1.3 handshake + `TlsStream` + `TlsConfig`), `h2` (HTTP/2 framing + HPACK Huffman & dynamic table)                                 |
| `i18n`     | `locale` (`Locale`), `format` (`NumberFormatter`), `collator` (`Collator`)                                                                                                                                                                                                                   |
| `io`       | `stream` (`InputStream`/`OutputStream`/`Seek` + helpers), `descriptor` (`stdin()`), `memory`, `buffered` (`readLine`, `LinesIter`), `data` (`DataReader`/`DataWriter`), `combinators` (`LimitInputStream`, `TeeInputStream`, `MultiOutputStream`)                                            |
| `json`     | `value` (`JsonValue`, `Json`, `parseJson`, `stringifyJson`), `query` (`JsonPath`, `jsonQuery*`), `stream` (`JsonReader`)                                                                                                                                                                     |
| `log`      | `level` (`LogLevel`, `logLevelName`), `logger` (`LogRecord`, `LogSink`, `formatLogRecord`, `StderrSink`, `BufferSink`, `JsonLogSink`, `Logger`)                                                                                                                                              |
| `math`     | Re-exported `core/math` scalars, `linalg`, `ndview`, `stats`, `fft`, `numeric`, `ode`, `ode-ext`, `sparse`, `random` (`RngSource`, `Rng`, `SplitMix64`), `complex`, `signal`, `dense` (`Matrix`), `opt`, `opt-ext`, `dist`, `reach`, `uq`, `uq-ext`                                          |
| `mem`      | `arena`, `bytes`, `allocator`, `heap`, `box`, `rc` (`Rc`, `Weak`), `region` (`Region`, `RegionGuard`), `slab`, `scratch-plan`                                                                                                                                                                |
| `net`      | `address` (`SocketAddress`, `Ipv6Address`), `dns` (`Dns`), `options` (`SocketOptions`), `tcp`, `udp`                                                                                                                                                                                         |
| `query`    | Thin backwards-compatible re-export facade for `@modelscript/query` (`native/packages/query/`: Salsa-2022 incremental query engine & `WorkspaceIndex`)                                                                                                                                       |
| `regex`    | `compiler` (`RegexFlags`, `MAX_CAPTURE_GROUPS`, `compileNfaWithFlags`), `nfa` (`Regex`, `RegexMatch` w/ capture groups, `compileRegex`)                                                                                                                                                      |
| `sym`      | `connect`                                                                                                                                                                                                                                                                                    |
| `sync`     | `atomic`, `mutex`, `rwlock`, `condvar`, `once`, `semaphore`, `barrier`, `channel`, `spsc`, `concurrent-map`, `future` (`Promise`, `Future`, `Cancellation*`), `pool` (`Thread`, `TaskPool` w/ native workers), `executor`, `reactor`                                                         |
| `sys`      | `index` (args, exit), `time` (`Instant`), `random`, `env` (`setEnv`/`unsetEnv`/`envVars`), `os` (`osInfo`/`tempDir`/`homeDir`/`cwd`), `process` (`Command`/`CommandOutput`), `bootstrap/{fs,io,sys}`, `pal/*` (conditional backends)                                                         |
| `test`     | `assert` (`assert*`, `assertSliceEqual`, `assertMatches`, `expect*`), `bench` (`BenchStats` w/ median/p95/stddev), `suite` (`TestSuite`), and re-exported `Sarif*`/`Ctrf*` reporters from `data/reporters`                                                                                   |
| `text`     | `string`, `byte-buffer`, `string-buffer`, `parse` (`parseI64Radix`, `parseU64`, `parseU64Radix`), `utf8`, `unicode`, `codec` (UTF-16LE/BE, Latin-1), `ascii`, `ops` (`String.join`)                                                                                                          |
| `time`     | `datetime` (`DateTime`, `UtcOffset`, `ZonedDateTime`), `tz` (`TimeZone` IANA w/ DST), `duration` (`Duration`), re-exported `sys/time` clocks                                                                                                                                                 |
| `units`    | `units` (`Unit`, `UnitRegistry`, legacy `UnitSpec` + `unit*` algebra & affine conversions), `buckingham` (`buckinghamPiGroups`)                                                                                                                                                              |

## PAL conditional exports

`package.json#exports` routes Platform Abstraction Layer imports by target condition:

- `@modelscript/std/sys/pal`: `wasip2` (`sys/pal/wasip2/index.ms`), `posix` (`sys/pal/posix/index.ms`), `freestanding` / `embedded` / `kernel` / `baremetal` / `bare-metal` (`sys/pal/freestanding/index.ms`), `wasip1` / `wasm` / `default` (`sys/pal/wasi.ms`).
- Capability-scoped subpaths (`sys/pal/fs`, `sys/pal/env`, `sys/pal/random`, `sys/pal/time`, `sys/pal/net`, `sys/pal/poll`): select `posix` where available or `wasi-*.ms` for WASI/WASM targets.

Unused `declare` functions are pruned before checking, so programs only import the host functions they actually reference; the capability split is preserved for clarity and modularity.

## Stage-0 bootstrap shims

The compiler cold-start path uses minimal, stage0-compatible shims under `src/sys/bootstrap/`:

- `@modelscript/std/sys/bootstrap/fs`
- `@modelscript/std/sys/bootstrap/io`
- `@modelscript/std/sys/bootstrap/sys`

Modules reachable from `packages/compiler` stay stage0-compatible (`asc` cold start).

## OOP, overloading, and language conventions

- **`struct` is a value type, `class` a reference type.** `String`, `Error`, `Instant`, `SocketAddress`, `Unit`, `DateTime`, `UtcOffset`, `ZonedDateTime`, `BenchResult`, and `BenchStats` are value `struct`s; containers, `ByteBuffer`, `Matrix`, `SosFilter`, `UnitRegistry`, files, streams, allocators, and objects with identity are `class`es. Optional values use native nullable `T?` with `null` and `??`.
- **OO wrappers alongside zero-alloc kernels.** High-level classes (`SosFilter`, `Matrix`, `Unit`/`UnitRegistry`) wrap legacy pointer/arena free functions without altering or removing existing signatures. Existing DSP and LAPACK free functions stay zero-allocation (`@effects(no_alloc)`).
- **Method overloading & operator interfaces.** Arithmetic and comparison contracts live in `core/ops` (`Add`, `Sub`, `Mul`, `Div`, `Rem`, `Neg`, `Eq`, `Ord`, `Display`). Prefer named static factory methods (`Matrix.zeros`, `Matrix.identity`, `SosFilter.butterworthLowPass`, `UtcOffset.fromHoursMinutes`) and optional default parameters where distinct construction semantics exist.
- **Error-return `throws` / `try` / `throw` / `catch` + `errdefer`.** Functions and interface methods declare `throws E`, fail with `throw e;`, and callers propagate with `try expr` or handle with `try expr catch fallback` / `try expr catch (e) { … }`. Lowered to error-return values with zero unwinding (`sema/throws-lower.ms`).
- **Interfaces are types.** `InputStream` / `OutputStream` / `Hasher` / `Allocator` can be used for parameters, fields, locals and return types; values of any type that `implements` them convert implicitly and dispatch dynamically (closed-world tag switch generated by `sema/interface-values.ms`).
- **Generics:** explicit multi-argument lists work (`pair<A, B>(…)`); type arguments are inferred from arguments and expected types.
- **No allocator import.** The arena is an implicit prelude; constructors and closures allocate without importing `alloc`.
- `connect` is an ordinary identifier (`@modelscript/std/sym` exports it as a stdlib function).

## Remaining constraints

- Modules reachable from `packages/compiler` stay stage0-compatible (`asc` cold start); stage0 supports `import { a as b }`, `import * as ns`, enum member expressions, implicit `alloc`, `throws`/`try`/`catch`, and single-parameter generics.
- Value structs have inline nested layout, contiguous `Struct*` arrays, shadow-stack (`__sp`) allocation, and memberwise `==` / `!=`.
