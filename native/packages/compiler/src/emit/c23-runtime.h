/* SPDX-License-Identifier: AGPL-3.0-or-later */
/* ModelScript C23 self-contained runtime header (`emit/c23-runtime.h`).
 *
 * Dual-mode:
 *   - Freestanding (`-DMS_FREESTANDING`): zero libc/OS headers; static aligned
 *     linear memory buffer; inline byte-loop memory ops; direct volatile MMIO;
 *     pure bit/asm IEEE-754 math; __atomic_* builtins.
 *   - Hosted (default): dynamically growing calloc/realloc linear memory;
 *     POSIX libc bridges for `@external("wasi_snapshot_preview1", ...)` and
 *     `@external("libc", ...)`; linear-memory-backed volatile MMIO.
 */
#ifndef MODELSCRIPT_C23_RUNTIME_H
#define MODELSCRIPT_C23_RUNTIME_H

#ifndef MS_FREESTANDING
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#ifndef _DEFAULT_SOURCE
#define _DEFAULT_SOURCE
#endif
#endif

#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

/* Portable optimization hints for Clang/GCC C23 release builds */
#if defined(__clang__)
#  define MS_ASSUME(cond) __builtin_assume(cond)
#elif defined(__GNUC__)
#  define MS_ASSUME(cond) do { if (!(cond)) __builtin_unreachable(); } while (0)
#else
#  define MS_ASSUME(cond) ((void)0)
#endif
#if defined(__clang__) || defined(__GNUC__)
#  define MS_LIKELY(x)   __builtin_expect(!!(x), 1)
#  define MS_UNLIKELY(x) __builtin_expect(!!(x), 0)
#else
#  define MS_LIKELY(x)   (x)
#  define MS_UNLIKELY(x) (x)
#endif
#define MS_RESTRICT restrict

/* Signed i32 overflow-checked arithmetic for `--sanitize=overflow` (both hosted & freestanding) */
static inline int32_t ms_checked_add_i32(int32_t a, int32_t b) {
    int32_t r;
    if (__builtin_add_overflow(a, b, &r)) __builtin_trap();
    return r;
}
static inline int32_t ms_checked_sub_i32(int32_t a, int32_t b) {
    int32_t r;
    if (__builtin_sub_overflow(a, b, &r)) __builtin_trap();
    return r;
}
static inline int32_t ms_checked_mul_i32(int32_t a, int32_t b) {
    int32_t r;
    if (__builtin_mul_overflow(a, b, &r)) __builtin_trap();
    return r;
}

#ifndef MS_STATIC_MEM_PAGES
#define MS_STATIC_MEM_PAGES 32u
#endif
#ifndef MS_DATA_INIT_LEN
#define MS_DATA_INIT_LEN 0u
#endif
#ifndef MS_STACK_BASE
#define MS_STACK_BASE 65536u
#endif
#ifndef MS_STACK_LIMIT
#define MS_STACK_LIMIT 327680u
#endif
#ifndef MS_BUMP_START
#define MS_BUMP_START 327680u
#endif
#ifndef MS_MIN_PAGES
#define MS_MIN_PAGES 32u
#endif
#ifndef MS_STACK_ALIGN
#define MS_STACK_ALIGN 8u
#endif
#ifndef MS_STACK_ALLOC_LIMIT
#define MS_STACK_ALLOC_LIMIT 4096u
#endif
#ifndef MS_WORKER_STACK_SIZE
#define MS_WORKER_STACK_SIZE 65536u
#endif
#ifndef MS_MAX_WORKERS
#define MS_MAX_WORKERS 32u
#endif

/* 128-bit SIMD vector typedefs */
typedef uint8_t ms_v128  __attribute__((vector_size(16)));
typedef float   ms_f32x4 __attribute__((vector_size(16)));
typedef double  ms_f64x2 __attribute__((vector_size(16)));
typedef int32_t ms_i32x4 __attribute__((vector_size(16)));
typedef uint32_t ms_u32x4 __attribute__((vector_size(16)));
typedef uint64_t ms_u64x2 __attribute__((vector_size(16)));

#ifdef MS_FREESTANDING
/* Inline byte-loop raw copy/fill/zero (safe in -ffreestanding -fno-builtin) */
static inline void ms_mem_copy_raw(void *dst, const void *src, size_t n) {
    uint8_t *d = (uint8_t *)dst;
    const uint8_t *s = (const uint8_t *)src;
    if (d == s || n == 0u) return;
    if (d < s) {
        for (size_t i = 0u; i < n; i++) d[i] = s[i];
    } else {
        for (size_t i = n; i > 0u; i--) d[i - 1u] = s[i - 1u];
    }
}

static inline void ms_mem_fill_raw(void *dst, uint8_t val, size_t n) {
    uint8_t *d = (uint8_t *)dst;
    for (size_t i = 0u; i < n; i++) d[i] = val;
}

static inline void ms_mem_zero_raw(void *dst, size_t n) {
    ms_mem_fill_raw(dst, 0u, n);
}

typedef union { uint64_t u; double d; } ms_f64_bits_u;
typedef union { uint32_t u; float f; } ms_f32_bits_u;
typedef union { ms_v128 v; ms_f32x4 f4; ms_f64x2 d2; ms_i32x4 i4; ms_u32x4 u4; } ms_v128_cast_u;

static inline double   ms_f64_from_bits(uint64_t b) { ms_f64_bits_u x; x.u = b; return x.d; }
static inline uint64_t ms_f64_to_bits(double d)     { ms_f64_bits_u x; x.d = d; return x.u; }
static inline float    ms_f32_from_bits(uint32_t b) { ms_f32_bits_u x; x.u = b; return x.f; }
static inline uint32_t ms_f32_to_bits(float f)      { ms_f32_bits_u x; x.f = f; return x.u; }

/* Vector bitcasts (zero-cost register reinterpret via union in freestanding mode) */
static inline ms_v128  ms_v128_from_v128(ms_v128 v)   { return v; }
static inline ms_v128  ms_v128_from_f32x4(ms_f32x4 v) { ms_v128_cast_u x; x.f4 = v; return x.v; }
static inline ms_v128  ms_v128_from_f64x2(ms_f64x2 v) { ms_v128_cast_u x; x.d2 = v; return x.v; }
static inline ms_v128  ms_v128_from_i32x4(ms_i32x4 v) { ms_v128_cast_u x; x.i4 = v; return x.v; }
static inline ms_f32x4 ms_f32x4_from_v128(ms_v128 v)  { ms_v128_cast_u x; x.v = v; return x.f4; }
static inline ms_f64x2 ms_f64x2_from_v128(ms_v128 v)  { ms_v128_cast_u x; x.v = v; return x.d2; }
static inline ms_i32x4 ms_i32x4_from_v128(ms_v128 v)  { ms_v128_cast_u x; x.v = v; return x.i4; }
#else
static inline void ms_mem_copy_raw(void *dst, const void *src, size_t n) {
    if (n != 0u) __builtin_memmove(dst, src, n);
}

static inline void ms_mem_fill_raw(void *dst, uint8_t val, size_t n) {
    if (n != 0u) __builtin_memset(dst, val, n);
}

static inline void ms_mem_zero_raw(void *dst, size_t n) {
    if (n != 0u) __builtin_memset(dst, 0, n);
}

static inline double   ms_f64_from_bits(uint64_t b) { double d; __builtin_memcpy(&d, &b, 8u); return d; }
static inline uint64_t ms_f64_to_bits(double d)     { uint64_t b; __builtin_memcpy(&b, &d, 8u); return b; }
static inline float    ms_f32_from_bits(uint32_t b) { float f; __builtin_memcpy(&f, &b, 4u); return f; }
static inline uint32_t ms_f32_to_bits(float f)      { uint32_t b; __builtin_memcpy(&b, &f, 4u); return b; }

/* Vector bitcasts (zero-cost register reinterpret at -O2) */
static inline ms_v128  ms_v128_from_v128(ms_v128 v)   { return v; }
static inline ms_v128  ms_v128_from_f32x4(ms_f32x4 v) { ms_v128 r; __builtin_memcpy(&r, &v, 16u); return r; }
static inline ms_v128  ms_v128_from_f64x2(ms_f64x2 v) { ms_v128 r; __builtin_memcpy(&r, &v, 16u); return r; }
static inline ms_v128  ms_v128_from_i32x4(ms_i32x4 v) { ms_v128 r; __builtin_memcpy(&r, &v, 16u); return r; }
static inline ms_f32x4 ms_f32x4_from_v128(ms_v128 v)  { ms_f32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }
static inline ms_f64x2 ms_f64x2_from_v128(ms_v128 v)  { ms_f64x2 r; __builtin_memcpy(&r, &v, 16u); return r; }
static inline ms_i32x4 ms_i32x4_from_v128(ms_v128 v)  { ms_i32x4 r; __builtin_memcpy(&r, &v, 16u); return r; }
#endif

#ifdef MS_FREESTANDING
/* ================= Freestanding Linear Memory (zero libc) ================= */
static _Alignas(16) uint8_t __ms_static_mem[MS_STATIC_MEM_PAGES * 65536u];
static uint8_t *__ms_mem = __ms_static_mem;
static uint32_t __ms_mem_pages = MS_STATIC_MEM_PAGES;
static uint32_t __ms_mem_cap_pages = MS_STATIC_MEM_PAGES;

static inline __attribute__((noreturn, cold)) void __ms_trap(void) {
    __builtin_trap();
}

static inline void __ms_ensure_mem(void) {
    __ms_mem = __ms_static_mem;
}

static inline int32_t ms_memory_grow(int32_t delta) {
    uint32_t prev = __ms_mem_pages;
    if (delta == 0) return (int32_t)prev;
    if (delta < 0) return -1;
    uint32_t ud = (uint32_t)delta;
    if (ud > __ms_mem_cap_pages - prev) return -1;
    __ms_mem_pages = prev + ud;
    return (int32_t)prev;
}

static inline void ms_mem_copy(uint32_t dst, uint32_t src, uint32_t len) {
    ms_mem_copy_raw(__ms_mem + dst, __ms_mem + src, (size_t)len);
}

static inline void ms_mem_fill(uint32_t dst, int32_t val, uint32_t len) {
    ms_mem_fill_raw(__ms_mem + dst, (uint8_t)val, (size_t)len);
}

static inline void ms_mem_zero(uint32_t dst, uint32_t len) {
    ms_mem_zero_raw(__ms_mem + dst, (size_t)len);
}

/* Direct volatile MMIO accessors in freestanding mode */
static inline uint8_t  ms_volatile_load_u8(uint32_t addr)  { return *(volatile uint8_t  *)(uintptr_t)addr; }
static inline uint16_t ms_volatile_load_u16(uint32_t addr) { return *(volatile uint16_t *)(uintptr_t)addr; }
static inline uint32_t ms_volatile_load_u32(uint32_t addr) { return *(volatile uint32_t *)(uintptr_t)addr; }
static inline uint64_t ms_volatile_load_u64(uint32_t addr) { return *(volatile uint64_t *)(uintptr_t)addr; }
static inline void ms_volatile_store_u8(uint32_t addr, uint8_t v)   { *(volatile uint8_t  *)(uintptr_t)addr = v; }
static inline void ms_volatile_store_u16(uint32_t addr, uint16_t v) { *(volatile uint16_t *)(uintptr_t)addr = v; }
static inline void ms_volatile_store_u32(uint32_t addr, uint32_t v) { *(volatile uint32_t *)(uintptr_t)addr = v; }
static inline void ms_volatile_store_u64(uint32_t addr, uint64_t v) { *(volatile uint64_t *)(uintptr_t)addr = v; }

/* Freestanding IEEE-754 scalar math (zero libm/libc dependencies) */
static inline double ms_f64_abs(double x) {
    return ms_f64_from_bits(ms_f64_to_bits(x) & 0x7fffffffffffffffULL);
}
static inline float ms_f32_abs(float x) {
    return ms_f32_from_bits(ms_f32_to_bits(x) & 0x7fffffffu);
}
static inline double ms_f64_copysign(double x, double y) {
    return ms_f64_from_bits((ms_f64_to_bits(x) & 0x7fffffffffffffffULL) | (ms_f64_to_bits(y) & 0x8000000000000000ULL));
}
static inline float ms_f32_copysign(float x, float y) {
    return ms_f32_from_bits((ms_f32_to_bits(x) & 0x7fffffffu) | (ms_f32_to_bits(y) & 0x80000000u));
}
static inline double ms_f64_trunc(double x) {
    uint64_t u = ms_f64_to_bits(x);
    int exp = (int)((u >> 52) & 0x7ffu) - 1023;
    if (exp < 0) return ms_f64_from_bits(u & 0x8000000000000000ULL);
    if (exp >= 52) return x;
    uint64_t mask = (1ULL << (52 - exp)) - 1ULL;
    return ms_f64_from_bits(u & ~mask);
}
static inline float ms_f32_trunc(float x) {
    uint32_t u = ms_f32_to_bits(x);
    int exp = (int)((u >> 23) & 0xffu) - 127;
    if (exp < 0) return ms_f32_from_bits(u & 0x80000000u);
    if (exp >= 23) return x;
    uint32_t mask = (1u << (23 - exp)) - 1u;
    return ms_f32_from_bits(u & ~mask);
}
static inline double ms_f64_floor(double x) {
    double t = ms_f64_trunc(x);
    return (x < t) ? (t - 1.0) : t;
}
static inline float ms_f32_floor(float x) {
    float t = ms_f32_trunc(x);
    return (x < t) ? (t - 1.0f) : t;
}
static inline double ms_f64_ceil(double x) {
    double t = ms_f64_trunc(x);
    return (x > t) ? (t + 1.0) : t;
}
static inline float ms_f32_ceil(float x) {
    float t = ms_f32_trunc(x);
    return (x > t) ? (t + 1.0f) : t;
}
static inline double ms_f64_nearest(double x) {
    double ax = ms_f64_abs(x);
    if (!(ax < 4503599627370496.0)) return x; /* 2^52, NaN, Inf */
    double y = (ax + 4503599627370496.0) - 4503599627370496.0;
    return ms_f64_copysign(y, x);
}
static inline float ms_f32_nearest(float x) {
    float ax = ms_f32_abs(x);
    if (!(ax < 8388608.0f)) return x; /* 2^23, NaN, Inf */
    float y = (ax + 8388608.0f) - 8388608.0f;
    return ms_f32_copysign(y, x);
}
static inline double ms_f64_sqrt(double x) {
#if defined(__x86_64__) || defined(_M_X64)
    double r;
    __asm__("sqrtsd %1, %0" : "=x"(r) : "x"(x));
    return r;
#elif defined(__aarch64__)
    double r;
    __asm__("fsqrt %d0, %d1" : "=w"(r) : "w"(x));
    return r;
#else
    if (x != x || x < 0.0) return ms_f64_from_bits(0x7ff8000000000000ULL);
    if (x == 0.0 || x == ms_f64_from_bits(0x7ff0000000000000ULL)) return x;
    double g = x > 1.0 ? x : 1.0;
    for (int i = 0; i < 64; i++) g = 0.5 * (g + x / g);
    return g;
#endif
}
static inline float ms_f32_sqrt(float x) {
#if defined(__x86_64__) || defined(_M_X64)
    float r;
    __asm__("sqrtss %1, %0" : "=x"(r) : "x"(x));
    return r;
#elif defined(__aarch64__)
    float r;
    __asm__("fsqrt %s0, %s1" : "=w"(r) : "w"(x));
    return r;
#else
    if (x != x || x < 0.0f) return ms_f32_from_bits(0x7fc00000u);
    if (x == 0.0f || x == ms_f32_from_bits(0x7f800000u)) return x;
    float g = x > 1.0f ? x : 1.0f;
    for (int i = 0; i < 32; i++) g = 0.5f * (g + x / g);
    return g;
#endif
}

static inline int32_t ms_net_tcp_connect(uint32_t ip, int32_t port) { (void)ip; (void)port; return -52; }
static inline int32_t ms_net_tcp_bind(uint32_t ip, int32_t port, int32_t backlog) { (void)ip; (void)port; (void)backlog; return -52; }
static inline int32_t ms_net_local_port(int32_t fd) { (void)fd; return -52; }
static inline int32_t ms_net_udp_bind(uint32_t ip, int32_t port) { (void)ip; (void)port; return -52; }
static inline int32_t ms_net_udp_send_to(int32_t fd, uint32_t ptr, uint32_t len, uint32_t ip, int32_t port) { (void)fd; (void)ptr; (void)len; (void)ip; (void)port; return -52; }
static inline int32_t ms_net_udp_recv_from(int32_t fd, uint32_t ptr, uint32_t len, uint32_t out_ip_ptr, uint32_t out_port_ptr) { (void)fd; (void)ptr; (void)len; (void)out_ip_ptr; (void)out_port_ptr; return -52; }

#else
/* ================= Hosted Linear Memory (POSIX / libc) ================= */
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <math.h>
#include <unistd.h>
#include <fcntl.h>
#include <dirent.h>
#include <time.h>
#include <errno.h>
#include <sys/stat.h>
#include <sys/random.h>
#include <pthread.h>
#include <sched.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#if defined(__unix__) || defined(__APPLE__)
#include <sys/mman.h>
#ifdef MAP_NORESERVE
#define MS_MAP_NORESERVE MAP_NORESERVE
#else
#define MS_MAP_NORESERVE 0
#endif
#ifdef MAP_ANONYMOUS
#define MS_MAP_ANON MAP_ANONYMOUS
#elif defined(MAP_ANON)
#define MS_MAP_ANON MAP_ANON
#else
#define MS_MAP_ANON 0
#endif
#endif

extern char **environ;

static pthread_mutex_t __ms_mem_mu = PTHREAD_MUTEX_INITIALIZER;
static uint8_t *__ms_mem = NULL;
static uint32_t __ms_mem_pages = 0u;
static bool __ms_mem_is_mmap = false;
static int __ms_argc = 0;
static char **__ms_argv = NULL;

static inline __attribute__((noreturn, cold)) void __ms_trap(void) {
    abort();
}

static inline void __ms_ensure_mem(void) {
    if (__ms_mem != NULL) return;
    uint32_t init_pages = (MS_MIN_PAGES > 32u) ? MS_MIN_PAGES : 32u;
#if (defined(__unix__) || defined(__APPLE__)) && (SIZE_MAX >= 4294967296ULL)
    if (MS_MAP_ANON != 0) {
        void *m = mmap(
            NULL,
            (size_t)4294967296ULL,
            PROT_READ | PROT_WRITE,
            MAP_PRIVATE | MS_MAP_ANON | MS_MAP_NORESERVE,
            -1,
            0
        );
        if (m != MAP_FAILED) {
            __ms_mem = (uint8_t *)m;
            __ms_mem_pages = init_pages;
            __ms_mem_is_mmap = true;
            return;
        }
    }
#endif
    __ms_mem = (uint8_t *)calloc((size_t)init_pages, 65536u);
    if (__ms_mem == NULL) abort();
    __ms_mem_pages = init_pages;
    __ms_mem_is_mmap = false;
}

static inline int32_t ms_memory_grow(int32_t delta) {
    __ms_ensure_mem();
    pthread_mutex_lock(&__ms_mem_mu);
    uint32_t prev = __ms_mem_pages;
    if (delta == 0) {
        pthread_mutex_unlock(&__ms_mem_mu);
        return (int32_t)prev;
    }
    if (delta < 0) {
        pthread_mutex_unlock(&__ms_mem_mu);
        return -1;
    }
    uint32_t ud = (uint32_t)delta;
    if (ud > 65536u - prev) {
        pthread_mutex_unlock(&__ms_mem_mu);
        return -1;
    }
    uint32_t next = prev + ud;
    if (__ms_mem_is_mmap) {
        __ms_mem_pages = next;
        pthread_mutex_unlock(&__ms_mem_mu);
        return (int32_t)prev;
    }
    uint8_t *nm = (uint8_t *)realloc(__ms_mem, (size_t)next * 65536u);
    if (nm == NULL) {
        pthread_mutex_unlock(&__ms_mem_mu);
        return -1;
    }
    memset(nm + (size_t)prev * 65536u, 0, (size_t)ud * 65536u);
    __ms_mem = nm;
    __ms_mem_pages = next;
    pthread_mutex_unlock(&__ms_mem_mu);
    return (int32_t)prev;
}

static inline void ms_mem_copy(uint32_t dst, uint32_t src, uint32_t len) {
    if (len == 0u) return;
    __builtin_memmove(__ms_mem + dst, __ms_mem + src, (size_t)len);
}

static inline void ms_mem_fill(uint32_t dst, int32_t val, uint32_t len) {
    if (len == 0u) return;
    __builtin_memset(__ms_mem + dst, val, (size_t)len);
}

static inline void ms_mem_zero(uint32_t dst, uint32_t len) {
    if (len == 0u) return;
    __builtin_memset(__ms_mem + dst, 0, (size_t)len);
}

static inline void __ms_reset_mem(void) {
    if (__ms_mem == NULL) return;
    uint32_t init_pages = (MS_MIN_PAGES > 32u) ? MS_MIN_PAGES : 32u;
    if (__ms_mem_is_mmap) {
#if defined(__linux__) && defined(MADV_DONTNEED) && (SIZE_MAX >= 4294967296ULL)
        if (madvise(__ms_mem, (size_t)__ms_mem_pages * 65536u, MADV_DONTNEED) == 0) {
            __ms_mem_pages = init_pages;
            return;
        }
#endif
        if (__ms_mem_pages != init_pages) {
#if (defined(__unix__) || defined(__APPLE__)) && (SIZE_MAX >= 4294967296ULL)
            munmap(__ms_mem, (size_t)4294967296ULL);
#endif
            __ms_mem_is_mmap = false;
            __ms_mem = NULL;
            __ms_mem_pages = 0u;
        } else {
            __builtin_memset(__ms_mem, 0, (size_t)init_pages * 65536u);
        }
    } else if (__ms_mem_pages != init_pages) {
        free(__ms_mem);
        __ms_mem = NULL;
        __ms_mem_pages = 0u;
    } else {
        __builtin_memset(__ms_mem, 0, (size_t)init_pages * 65536u);
    }
}

/* Hosted MMIO operates over linear memory so allocated register mock buffers work */
static inline uint8_t  ms_volatile_load_u8(uint32_t addr)  { return *(volatile uint8_t  *)(__ms_mem + addr); }
static inline uint16_t ms_volatile_load_u16(uint32_t addr) { return *(volatile uint16_t *)(__ms_mem + addr); }
static inline uint32_t ms_volatile_load_u32(uint32_t addr) { return *(volatile uint32_t *)(__ms_mem + addr); }
static inline uint64_t ms_volatile_load_u64(uint32_t addr) { return *(volatile uint64_t *)(__ms_mem + addr); }
static inline void ms_volatile_store_u8(uint32_t addr, uint8_t v)   { *(volatile uint8_t  *)(__ms_mem + addr) = v; }
static inline void ms_volatile_store_u16(uint32_t addr, uint16_t v) { *(volatile uint16_t *)(__ms_mem + addr) = v; }
static inline void ms_volatile_store_u32(uint32_t addr, uint32_t v) { *(volatile uint32_t *)(__ms_mem + addr) = v; }
static inline void ms_volatile_store_u64(uint32_t addr, uint64_t v) { *(volatile uint64_t *)(__ms_mem + addr) = v; }

static inline double ms_f64_sqrt(double x)     { return sqrt(x); }
static inline double ms_f64_floor(double x)    { return floor(x); }
static inline double ms_f64_ceil(double x)     { return ceil(x); }
static inline double ms_f64_trunc(double x)    { return trunc(x); }
static inline double ms_f64_nearest(double x)  { return rint(x); }
static inline double ms_f64_abs(double x)      { return fabs(x); }
static inline double ms_f64_copysign(double x, double y) { return copysign(x, y); }
static inline float  ms_f32_sqrt(float x)      { return sqrtf(x); }
static inline float  ms_f32_floor(float x)     { return floorf(x); }
static inline float  ms_f32_ceil(float x)      { return ceilf(x); }
static inline float  ms_f32_trunc(float x)     { return truncf(x); }
static inline float  ms_f32_nearest(float x)   { return rintf(x); }
static inline float  ms_f32_abs(float x)       { return fabsf(x); }
static inline float  ms_f32_copysign(float x, float y)   { return copysignf(x, y); }

/* ================= WASI Preview 1 -> POSIX libc bridges ================= */
static inline int32_t ms_errno_to_wasi(int e) {
    switch (e) {
        case 0: return 0;
        case EACCES: return 2;
        case EAGAIN: return 6;
        case EBADF: return 8;
        case ECONNREFUSED: return 14;
        case ECONNRESET: return 15;
        case EEXIST: return 20;
        case EINVAL: return 28;
        case EIO: return 29;
        case EISDIR: return 31;
        case ENOENT: return 44;
        case ENOSYS: return 52;
        case ENOTDIR: return 54;
        case ENOTEMPTY: return 55;
        case EPERM: return 63;
        case EPIPE: return 64;
        case ETIMEDOUT: return 73;
        default: return 29;
    }
}

static inline int ms_wasi_dirfd(int32_t dirfd) {
    return (dirfd == 3) ? AT_FDCWD : (int)dirfd;
}

typedef struct {
    char *name;
    uint8_t dtype;
} ms_dirent_item;

static int ms_dirent_cmp(const void *a, const void *b) {
    return strcmp(((const ms_dirent_item *)a)->name, ((const ms_dirent_item *)b)->name);
}

static inline int32_t ms_wasi_fd_write(int32_t fd, uint32_t iovs, int32_t iovs_len, uint32_t nwritten) {
    size_t total = 0u;
    for (int32_t i = 0; i < iovs_len; i++) {
        uint32_t ptr = 0u, len = 0u;
        memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);
        memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);
        ssize_t n = write(fd, __ms_mem + ptr, (size_t)len);
        if (n < 0) return ms_errno_to_wasi(errno);
        total += (size_t)n;
    }
    uint32_t nw = (uint32_t)total;
    memcpy(__ms_mem + nwritten, &nw, 4u);
    return 0;
}

static inline int32_t ms_wasi_fd_read(int32_t fd, uint32_t iovs, int32_t iovs_len, uint32_t nread) {
    size_t total = 0u;
    for (int32_t i = 0; i < iovs_len; i++) {
        uint32_t ptr = 0u, len = 0u;
        memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);
        memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);
        ssize_t n = read(fd, __ms_mem + ptr, (size_t)len);
        if (n < 0) return ms_errno_to_wasi(errno);
        total += (size_t)n;
        if ((size_t)n < (size_t)len) break;
    }
    uint32_t nr = (uint32_t)total;
    memcpy(__ms_mem + nread, &nr, 4u);
    return 0;
}

static inline int32_t ms_wasi_fd_close(int32_t fd) {
    if (close(fd) < 0) return ms_errno_to_wasi(errno);
    return 0;
}

static inline int32_t ms_wasi_fd_seek(int32_t fd, int64_t offset, int32_t whence, uint32_t out_ptr) {
    int pw = (whence == 0) ? SEEK_SET : ((whence == 1) ? SEEK_CUR : ((whence == 2) ? SEEK_END : -1));
    if (pw < 0) return 28;
    off_t r = lseek(fd, (off_t)offset, pw);
    if (r < 0) return ms_errno_to_wasi(errno);
    uint64_t pos = (uint64_t)r;
    memcpy(__ms_mem + out_ptr, &pos, 8u);
    return 0;
}

static inline int32_t ms_wasi_fd_readdir(int32_t fd, uint32_t buf_ptr, int32_t buf_len, int64_t cookie, uint32_t out_used) {
    if (buf_len < 0 || cookie < 0) return 28;
    int dfd = dup(fd);
    if (dfd < 0) return ms_errno_to_wasi(errno);
    DIR *dir = fdopendir(dfd);
    if (!dir) {
        int e = errno;
        close(dfd);
        return ms_errno_to_wasi(e);
    }
    rewinddir(dir);
    ms_dirent_item *items = NULL;
    size_t cnt = 0u, cap = 0u;
    struct dirent *de;
    while ((de = readdir(dir)) != NULL) {
        if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0) continue;
        if (cnt == cap) {
            size_t ncap = cap ? cap * 2u : 16u;
            ms_dirent_item *ni = (ms_dirent_item *)realloc(items, ncap * sizeof(ms_dirent_item));
            if (!ni) {
                for (size_t k = 0u; k < cnt; k++) free(items[k].name);
                free(items);
                closedir(dir);
                return 29;
            }
            items = ni;
            cap = ncap;
        }
        size_t nlen = strlen(de->d_name);
        char *nm = (char *)malloc(nlen + 1u);
        if (!nm) {
            for (size_t k = 0u; k < cnt; k++) free(items[k].name);
            free(items);
            closedir(dir);
            return 29;
        }
        memcpy(nm, de->d_name, nlen + 1u);
        uint8_t dt = 4u;
        if (de->d_type == DT_DIR) dt = 3u;
        else if (de->d_type == DT_REG) dt = 4u;
        else {
            struct stat st;
            if (fstatat(fd, de->d_name, &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISDIR(st.st_mode)) dt = 3u;
        }
        items[cnt].name = nm;
        items[cnt].dtype = dt;
        cnt++;
    }
    if (cnt > 1u) qsort(items, cnt, sizeof(ms_dirent_item), ms_dirent_cmp);
    size_t used = 0u, bcap = (size_t)buf_len;
    for (size_t i = (size_t)cookie; i < cnt; i++) {
        uint32_t nlen = (uint32_t)strlen(items[i].name);
        size_t rec = 24u + (size_t)nlen;
        if (used + rec > bcap) break;
        uint64_t next = (uint64_t)(i + 1u), ino = 0ULL;
        memcpy(__ms_mem + buf_ptr + used, &next, 8u);
        memcpy(__ms_mem + buf_ptr + used + 8u, &ino, 8u);
        memcpy(__ms_mem + buf_ptr + used + 16u, &nlen, 4u);
        __ms_mem[buf_ptr + used + 20u] = items[i].dtype;
        __ms_mem[buf_ptr + used + 21u] = 0u;
        __ms_mem[buf_ptr + used + 22u] = 0u;
        __ms_mem[buf_ptr + used + 23u] = 0u;
        memcpy(__ms_mem + buf_ptr + used + 24u, items[i].name, (size_t)nlen);
        used += rec;
    }
    for (size_t k = 0u; k < cnt; k++) free(items[k].name);
    free(items);
    closedir(dir);
    uint32_t u32 = (uint32_t)used;
    memcpy(__ms_mem + out_used, &u32, 4u);
    return 0;
}

static inline int32_t ms_wasi_path_open(
    int32_t dirfd, int32_t dirflags, uint32_t path_ptr, int32_t path_len,
    int32_t oflags, int64_t rights_base, int64_t rights_inh, int32_t fdflags, uint32_t out_fd
) {
    (void)dirflags; (void)rights_inh;
    if (path_len < 0 || path_len > 4096) return 28;
    char pbuf[4097];
    memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len);
    pbuf[path_len] = '\0';
    int pflags = 0;
    int can_r = (rights_base & 2) != 0;
    int can_w = (rights_base & 64) != 0;
    if (can_r && can_w) pflags = O_RDWR;
    else if (can_w) pflags = O_WRONLY;
    else pflags = O_RDONLY;
    if (oflags & 1) pflags |= O_CREAT;
    if (oflags & 8) pflags |= O_TRUNC;
    if (oflags & 2) pflags |= O_DIRECTORY;
    if (fdflags & 1) pflags |= O_APPEND;
    int fd = openat(ms_wasi_dirfd(dirfd), pbuf, pflags, 0644);
    if (fd < 0) return ms_errno_to_wasi(errno);
    int32_t fdi = (int32_t)fd;
    memcpy(__ms_mem + out_fd, &fdi, 4u);
    return 0;
}

static inline int32_t ms_wasi_path_filestat_get(int32_t dirfd, int32_t flags, uint32_t path_ptr, int32_t path_len, uint32_t out_ptr) {
    if (path_len < 0 || path_len > 4096) return 28;
    char pbuf[4097];
    memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len);
    pbuf[path_len] = '\0';
    struct stat st;
    int af = (flags & 1) ? 0 : AT_SYMLINK_NOFOLLOW;
    if (fstatat(ms_wasi_dirfd(dirfd), pbuf, &st, af) < 0) return ms_errno_to_wasi(errno);
    memset(__ms_mem + out_ptr, 0, 64u);
    __ms_mem[out_ptr + 16u] = S_ISDIR(st.st_mode) ? 3u : (S_ISREG(st.st_mode) ? 4u : 0u);
    uint64_t sz = (uint64_t)st.st_size;
    memcpy(__ms_mem + out_ptr + 32u, &sz, 8u);
    return 0;
}

static inline int32_t ms_wasi_path_unlink_file(int32_t dirfd, uint32_t path_ptr, int32_t path_len) {
    if (path_len < 0 || path_len > 4096) return 28;
    char pbuf[4097];
    memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len);
    pbuf[path_len] = '\0';
    return unlinkat(ms_wasi_dirfd(dirfd), pbuf, 0) < 0 ? ms_errno_to_wasi(errno) : 0;
}

static inline int32_t ms_wasi_path_create_directory(int32_t dirfd, uint32_t path_ptr, int32_t path_len) {
    if (path_len < 0 || path_len > 4096) return 28;
    char pbuf[4097];
    memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len);
    pbuf[path_len] = '\0';
    return mkdirat(ms_wasi_dirfd(dirfd), pbuf, 0755) < 0 ? ms_errno_to_wasi(errno) : 0;
}

static inline int32_t ms_wasi_path_remove_directory(int32_t dirfd, uint32_t path_ptr, int32_t path_len) {
    if (path_len < 0 || path_len > 4096) return 28;
    char pbuf[4097];
    memcpy(pbuf, __ms_mem + path_ptr, (size_t)path_len);
    pbuf[path_len] = '\0';
    return unlinkat(ms_wasi_dirfd(dirfd), pbuf, AT_REMOVEDIR) < 0 ? ms_errno_to_wasi(errno) : 0;
}

static inline int32_t ms_wasi_environ_sizes_get(uint32_t count_ptr, uint32_t size_ptr) {
    uint32_t cnt = 0u, sz = 0u;
    if (environ != NULL) {
        while (environ[cnt] != NULL) {
            sz += (uint32_t)strlen(environ[cnt]) + 1u;
            cnt++;
        }
    }
    memcpy(__ms_mem + count_ptr, &cnt, 4u);
    memcpy(__ms_mem + size_ptr, &sz, 4u);
    return 0;
}

static inline int32_t ms_wasi_environ_get(uint32_t env_ptr, uint32_t buf_ptr) {
    uint32_t off = buf_ptr;
    if (environ != NULL) {
        for (uint32_t i = 0u; environ[i] != NULL; i++) {
            memcpy(__ms_mem + env_ptr + i * 4u, &off, 4u);
            size_t n = strlen(environ[i]) + 1u;
            memcpy(__ms_mem + off, environ[i], n);
            off += (uint32_t)n;
        }
    }
    return 0;
}

static inline int32_t ms_wasi_args_sizes_get(uint32_t argc_ptr, uint32_t argv_buf_size_ptr) {
    uint32_t ac = (uint32_t)(__ms_argc > 0 ? __ms_argc : 0);
    uint32_t sz = 0u;
    for (int i = 0; i < __ms_argc; i++) {
        if (__ms_argv != NULL && __ms_argv[i] != NULL) sz += (uint32_t)strlen(__ms_argv[i]) + 1u;
    }
    memcpy(__ms_mem + argc_ptr, &ac, 4u);
    memcpy(__ms_mem + argv_buf_size_ptr, &sz, 4u);
    return 0;
}

static inline int32_t ms_wasi_args_get(uint32_t argv_ptr, uint32_t argv_buf_ptr) {
    uint32_t off = argv_buf_ptr;
    for (int i = 0; i < __ms_argc; i++) {
        memcpy(__ms_mem + argv_ptr + (uint32_t)(i * 4), &off, 4u);
        const char *s = (__ms_argv != NULL && __ms_argv[i] != NULL) ? __ms_argv[i] : "";
        size_t n = strlen(s) + 1u;
        memcpy(__ms_mem + off, s, n);
        off += (uint32_t)n;
    }
    return 0;
}

static inline void ms_wasi_proc_exit(int32_t code) {
    exit(code);
}

static inline int32_t ms_wasi_clock_time_get(int32_t clock_id, int64_t precision, uint32_t out_ptr) {
    (void)precision;
    struct timespec ts;
    clockid_t cid = (clock_id == 0) ? CLOCK_REALTIME : CLOCK_MONOTONIC;
    if (clock_gettime(cid, &ts) < 0) return ms_errno_to_wasi(errno);
    uint64_t ns = (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
    memcpy(__ms_mem + out_ptr, &ns, 8u);
    return 0;
}

static inline int32_t ms_wasi_random_get(uint32_t buf_ptr, int32_t len) {
    if (len <= 0) return 0;
    size_t done = 0u;
    while (done < (size_t)len) {
        ssize_t n = getrandom(__ms_mem + buf_ptr + done, (size_t)len - done, 0);
        if (n < 0) return ms_errno_to_wasi(errno);
        done += (size_t)n;
    }
    return 0;
}

/* ================= `@external("libc", ...)` bridges ================= */
static inline int32_t ms_libc_read(int32_t fd, uint32_t buf, int32_t count) {
    return (int32_t)read(fd, __ms_mem + buf, (size_t)count);
}
static inline int32_t ms_libc_write(int32_t fd, uint32_t buf, int32_t count) {
    return (int32_t)write(fd, __ms_mem + buf, (size_t)count);
}
static inline int32_t ms_libc_close(int32_t fd) {
    return (int32_t)close(fd);
}
static inline int32_t ms_libc_open(uint32_t path, int32_t flags, int32_t mode) {
    return (int32_t)open((const char *)(__ms_mem + path), flags, mode);
}
static inline int64_t ms_libc_lseek(int32_t fd, int64_t offset, int32_t whence) {
    return (int64_t)lseek(fd, (off_t)offset, whence);
}
static inline int32_t ms_libc_unlink(uint32_t path) {
    return (int32_t)unlink((const char *)(__ms_mem + path));
}
static inline int32_t ms_libc_mkdir(uint32_t path, int32_t mode) {
    return (int32_t)mkdir((const char *)(__ms_mem + path), (mode_t)mode);
}
static inline int32_t ms_libc_rmdir(uint32_t path) {
    return (int32_t)rmdir((const char *)(__ms_mem + path));
}
static inline void ms_libc_exit(int32_t code) {
    _exit(code);
}
static inline int32_t ms_libc_clock_gettime(int32_t cid, uint32_t ts_ptr) {
    struct timespec ts;
    int r = clock_gettime((clockid_t)cid, &ts);
    if (r == 0) {
        int64_t sec = (int64_t)ts.tv_sec;
        int64_t nsec = (int64_t)ts.tv_nsec;
        memcpy(__ms_mem + ts_ptr, &sec, 8u);
        memcpy(__ms_mem + ts_ptr + 8u, &nsec, 8u);
    }
    return (int32_t)r;
}
static inline int32_t ms_libc_getrandom(uint32_t buf, int32_t len, uint32_t flags) {
    return (int32_t)getrandom(__ms_mem + buf, (size_t)len, flags);
}

/* ================= Hosted Socket Bridges ================= */
static inline int32_t ms_wasi_sock_accept(int32_t fd, int32_t flags, uint32_t out_fd) {
    (void)flags;
    int nfd = accept(fd, NULL, NULL);
    if (nfd < 0) return ms_errno_to_wasi(errno);
    int32_t fdi = (int32_t)nfd;
    memcpy(__ms_mem + out_fd, &fdi, 4u);
    return 0;
}

static inline int32_t ms_wasi_sock_recv(int32_t fd, uint32_t iovs, int32_t iovs_len, int32_t ri_flags, uint32_t nread, uint32_t ro_flags) {
    int pflags = 0;
    if (ri_flags & 1) pflags |= MSG_PEEK;
    if (ri_flags & 2) pflags |= MSG_WAITALL;
    size_t total = 0u;
    for (int32_t i = 0; i < iovs_len; i++) {
        uint32_t ptr = 0u, len = 0u;
        memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);
        memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);
        ssize_t n = recv(fd, __ms_mem + ptr, (size_t)len, pflags);
        if (n < 0) return ms_errno_to_wasi(errno);
        total += (size_t)n;
        if ((size_t)n < (size_t)len) break;
    }
    uint32_t nr = (uint32_t)total;
    memcpy(__ms_mem + nread, &nr, 4u);
    if (ro_flags != 0u) {
        uint16_t ro = 0u;
        memcpy(__ms_mem + ro_flags, &ro, 2u);
    }
    return 0;
}

static inline int32_t ms_wasi_sock_send(int32_t fd, uint32_t iovs, int32_t iovs_len, int32_t si_flags, uint32_t nwritten) {
    (void)si_flags;
    size_t total = 0u;
    for (int32_t i = 0; i < iovs_len; i++) {
        uint32_t ptr = 0u, len = 0u;
        memcpy(&ptr, __ms_mem + iovs + (uint32_t)(i * 8), 4u);
        memcpy(&len, __ms_mem + iovs + (uint32_t)(i * 8 + 4), 4u);
        ssize_t n = send(fd, __ms_mem + ptr, (size_t)len, 0);
        if (n < 0) return ms_errno_to_wasi(errno);
        total += (size_t)n;
        if ((size_t)n < (size_t)len) break;
    }
    uint32_t nw = (uint32_t)total;
    memcpy(__ms_mem + nwritten, &nw, 4u);
    return 0;
}

static inline int32_t ms_wasi_sock_shutdown(int32_t fd, int32_t how) {
    int ph = (how == 1) ? SHUT_RD : ((how == 2) ? SHUT_WR : ((how == 3) ? SHUT_RDWR : -1));
    if (ph < 0) return 28;
    return shutdown(fd, ph) < 0 ? ms_errno_to_wasi(errno) : 0;
}

static inline int32_t ms_libc_accept(int32_t fd, uint32_t addr, uint32_t addrlen) {
    struct sockaddr *sa = (addr != 0u) ? (struct sockaddr *)(__ms_mem + addr) : NULL;
    socklen_t slen = 0u;
    socklen_t *slp = NULL;
    if (addrlen != 0u) {
        uint32_t l32 = 0u;
        memcpy(&l32, __ms_mem + addrlen, 4u);
        slen = (socklen_t)l32;
        slp = &slen;
    }
    int r = accept(fd, sa, slp);
    if (r >= 0 && addrlen != 0u) {
        uint32_t l32 = (uint32_t)slen;
        memcpy(__ms_mem + addrlen, &l32, 4u);
    }
    return (int32_t)r;
}

static inline int32_t ms_libc_recv(int32_t fd, uint32_t buf, int32_t len, int32_t flags) {
    return (int32_t)recv(fd, __ms_mem + buf, (size_t)len, flags);
}

static inline int32_t ms_libc_send(int32_t fd, uint32_t buf, int32_t len, int32_t flags) {
    return (int32_t)send(fd, __ms_mem + buf, (size_t)len, flags);
}

static inline int32_t ms_libc_shutdown(int32_t fd, int32_t how) {
    return (int32_t)shutdown(fd, how);
}

static inline int32_t ms_net_tcp_connect(uint32_t ip, int32_t port) {
    if (port < 0 || port > 65535) return -28;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -ms_errno_to_wasi(errno);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(ip);
    addr.sin_port = htons((uint16_t)port);
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int e = errno;
        close(fd);
        return -ms_errno_to_wasi(e);
    }
    return (int32_t)fd;
}

static inline int32_t ms_net_tcp_bind(uint32_t ip, int32_t port, int32_t backlog) {
    if (port < 0 || port > 65535) return -28;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -ms_errno_to_wasi(errno);
    int yes = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(ip);
    addr.sin_port = htons((uint16_t)port);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int e = errno;
        close(fd);
        return -ms_errno_to_wasi(e);
    }
    if (listen(fd, backlog > 0 ? backlog : 128) < 0) {
        int e = errno;
        close(fd);
        return -ms_errno_to_wasi(e);
    }
    return (int32_t)fd;
}

static inline int32_t ms_net_local_port(int32_t fd) {
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    socklen_t alen = (socklen_t)sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &alen) < 0) {
        return -ms_errno_to_wasi(errno);
    }
    return (int32_t)ntohs(addr.sin_port);
}

static inline int32_t ms_net_udp_bind(uint32_t ip, int32_t port) {
    if (port < 0 || port > 65535) return -28;
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return -ms_errno_to_wasi(errno);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(ip);
    addr.sin_port = htons((uint16_t)port);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int e = errno;
        close(fd);
        return -ms_errno_to_wasi(e);
    }
    return (int32_t)fd;
}

static inline int32_t ms_net_udp_send_to(int32_t fd, uint32_t ptr, uint32_t len, uint32_t ip, int32_t port) {
    if (port < 0 || port > 65535) return -28;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(ip);
    addr.sin_port = htons((uint16_t)port);
    ssize_t n = sendto(fd, __ms_mem + ptr, (size_t)len, 0, (struct sockaddr *)&addr, sizeof(addr));
    if (n < 0) return -ms_errno_to_wasi(errno);
    return (int32_t)n;
}

static inline int32_t ms_net_udp_recv_from(int32_t fd, uint32_t ptr, uint32_t len, uint32_t out_ip_ptr, uint32_t out_port_ptr) {
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    socklen_t alen = (socklen_t)sizeof(addr);
    ssize_t n = recvfrom(fd, __ms_mem + ptr, (size_t)len, 0, (struct sockaddr *)&addr, &alen);
    if (n < 0) return -ms_errno_to_wasi(errno);
    if (out_ip_ptr != 0u) {
        uint32_t sip = (uint32_t)ntohl(addr.sin_addr.s_addr);
        memcpy(__ms_mem + out_ip_ptr, &sip, 4u);
    }
    if (out_port_ptr != 0u) {
        int32_t sport = (int32_t)ntohs(addr.sin_port);
        memcpy(__ms_mem + out_port_ptr, &sport, 4u);
    }
    return (int32_t)n;
}
#endif /* MS_FREESTANDING */

/* ================= Linear Memory Load / Store Helpers ================= */
#ifdef MS_FREESTANDING
typedef struct __attribute__((packed)) { uint16_t v; } ms_u16_u;
typedef struct __attribute__((packed)) { int16_t  v; } ms_i16_u;
typedef struct __attribute__((packed)) { int32_t  v; } ms_i32_u;
typedef struct __attribute__((packed)) { uint32_t v; } ms_u32_u;
typedef struct __attribute__((packed)) { int64_t  v; } ms_i64_u;
typedef struct __attribute__((packed)) { uint64_t v; } ms_u64_u;
typedef struct __attribute__((packed)) { float    v; } ms_f32_u;
typedef struct __attribute__((packed)) { double   v; } ms_f64_u;
typedef struct __attribute__((packed)) { ms_v128  v; } ms_v128_u;

static inline uint32_t ms_load_u8(uint32_t addr)  { return (uint32_t)__ms_mem[addr]; }
static inline int32_t  ms_load_i8(uint32_t addr)  { return (int32_t)(int8_t)__ms_mem[addr]; }
static inline uint32_t ms_load_u16(uint32_t addr) { return (uint32_t)((const ms_u16_u *)(__ms_mem + addr))->v; }
static inline int32_t  ms_load_i16(uint32_t addr) { return (int32_t)((const ms_i16_u *)(__ms_mem + addr))->v; }
static inline int32_t  ms_load_i32(uint32_t addr) { return ((const ms_i32_u *)(__ms_mem + addr))->v; }
static inline uint32_t ms_load_u32(uint32_t addr) { return ((const ms_u32_u *)(__ms_mem + addr))->v; }
static inline int64_t  ms_load_i64(uint32_t addr) { return ((const ms_i64_u *)(__ms_mem + addr))->v; }
static inline uint64_t ms_load_u64(uint32_t addr) { return ((const ms_u64_u *)(__ms_mem + addr))->v; }
static inline float    ms_load_f32(uint32_t addr) { return ((const ms_f32_u *)(__ms_mem + addr))->v; }
static inline double   ms_load_f64(uint32_t addr) { return ((const ms_f64_u *)(__ms_mem + addr))->v; }
static inline ms_v128  ms_v128_load(uint32_t addr) { return ((const ms_v128_u *)(__ms_mem + addr))->v; }

static inline void ms_store_u8(uint32_t addr, uint32_t v)  { __ms_mem[addr] = (uint8_t)v; }
static inline void ms_store_i8(uint32_t addr, int32_t v)   { __ms_mem[addr] = (uint8_t)v; }
static inline void ms_store_u16(uint32_t addr, uint32_t v) { ((ms_u16_u *)(__ms_mem + addr))->v = (uint16_t)v; }
static inline void ms_store_i16(uint32_t addr, int32_t v)  { ((ms_i16_u *)(__ms_mem + addr))->v = (int16_t)v; }
static inline void ms_store_i32(uint32_t addr, int32_t v)  { ((ms_i32_u *)(__ms_mem + addr))->v = v; }
static inline void ms_store_u32(uint32_t addr, uint32_t v) { ((ms_u32_u *)(__ms_mem + addr))->v = v; }
static inline void ms_store_i64(uint32_t addr, int64_t v)  { ((ms_i64_u *)(__ms_mem + addr))->v = v; }
static inline void ms_store_u64(uint32_t addr, uint64_t v) { ((ms_u64_u *)(__ms_mem + addr))->v = v; }
static inline void ms_store_f32(uint32_t addr, float v)    { ((ms_f32_u *)(__ms_mem + addr))->v = v; }
static inline void ms_store_f64(uint32_t addr, double v)   { ((ms_f64_u *)(__ms_mem + addr))->v = v; }
static inline void ms_v128_store(uint32_t addr, ms_v128 v) { ((ms_v128_u *)(__ms_mem + addr))->v = v; }
#else
static inline uint32_t ms_load_u8(uint32_t addr)  { return (uint32_t)__ms_mem[addr]; }
static inline int32_t  ms_load_i8(uint32_t addr)  { return (int32_t)(int8_t)__ms_mem[addr]; }
static inline uint32_t ms_load_u16(uint32_t addr) { uint16_t v; __builtin_memcpy(&v, __ms_mem + addr, 2u); return (uint32_t)v; }
static inline int32_t  ms_load_i16(uint32_t addr) { int16_t v;  __builtin_memcpy(&v, __ms_mem + addr, 2u); return (int32_t)v; }
static inline int32_t  ms_load_i32(uint32_t addr) { int32_t v;  __builtin_memcpy(&v, __ms_mem + addr, 4u); return v; }
static inline uint32_t ms_load_u32(uint32_t addr) { uint32_t v; __builtin_memcpy(&v, __ms_mem + addr, 4u); return v; }
static inline int64_t  ms_load_i64(uint32_t addr) { int64_t v;  __builtin_memcpy(&v, __ms_mem + addr, 8u); return v; }
static inline uint64_t ms_load_u64(uint32_t addr) { uint64_t v; __builtin_memcpy(&v, __ms_mem + addr, 8u); return v; }
static inline float    ms_load_f32(uint32_t addr) { float v;    __builtin_memcpy(&v, __ms_mem + addr, 4u); return v; }
static inline double   ms_load_f64(uint32_t addr) { double v;   __builtin_memcpy(&v, __ms_mem + addr, 8u); return v; }
static inline ms_v128  ms_v128_load(uint32_t addr) { ms_v128 v; __builtin_memcpy(&v, __ms_mem + addr, 16u); return v; }

static inline void ms_store_u8(uint32_t addr, uint32_t v)  { __ms_mem[addr] = (uint8_t)v; }
static inline void ms_store_i8(uint32_t addr, int32_t v)   { __ms_mem[addr] = (uint8_t)v; }
static inline void ms_store_u16(uint32_t addr, uint32_t v) { uint16_t t = (uint16_t)v; __builtin_memcpy(__ms_mem + addr, &t, 2u); }
static inline void ms_store_i16(uint32_t addr, int32_t v)  { int16_t t  = (int16_t)v;  __builtin_memcpy(__ms_mem + addr, &t, 2u); }
static inline void ms_store_i32(uint32_t addr, int32_t v)  { __builtin_memcpy(__ms_mem + addr, &v, 4u); }
static inline void ms_store_u32(uint32_t addr, uint32_t v) { __builtin_memcpy(__ms_mem + addr, &v, 4u); }
static inline void ms_store_i64(uint32_t addr, int64_t v)  { __builtin_memcpy(__ms_mem + addr, &v, 8u); }
static inline void ms_store_u64(uint32_t addr, uint64_t v) { __builtin_memcpy(__ms_mem + addr, &v, 8u); }
static inline void ms_store_f32(uint32_t addr, float v)    { __builtin_memcpy(__ms_mem + addr, &v, 4u); }
static inline void ms_store_f64(uint32_t addr, double v)   { __builtin_memcpy(__ms_mem + addr, &v, 8u); }
static inline void ms_v128_store(uint32_t addr, ms_v128 v) { __builtin_memcpy(__ms_mem + addr, &v, 16u); }
#endif

/* ================= WASM-Exact Integer Arithmetic Helpers ================= */
static inline int32_t  ms_i32_div_s(int32_t a, int32_t b) {
    if (__builtin_expect(b == 0 || (a == INT32_MIN && b == -1), 0)) __ms_trap();
    return a / b;
}
static inline int32_t  ms_i32_rem_s(int32_t a, int32_t b) {
    if (__builtin_expect(b == 0, 0)) __ms_trap();
    if (__builtin_expect(a == INT32_MIN && b == -1, 0)) return 0;
    return a % b;
}
static inline uint32_t ms_i32_div_u(uint32_t a, uint32_t b) {
    if (__builtin_expect(b == 0u, 0)) __ms_trap();
    return a / b;
}
static inline uint32_t ms_i32_rem_u(uint32_t a, uint32_t b) {
    if (__builtin_expect(b == 0u, 0)) __ms_trap();
    return a % b;
}
static inline int32_t ms_i32_shr_s(int32_t a, int32_t b) {
    uint32_t ua = (uint32_t)a;
    uint32_t sh = ((uint32_t)b) & 31u;
    uint32_t m = 0u - (ua >> 31);
    return (int32_t)((ua >> sh) | (m ^ (m >> sh)));
}
static inline int64_t  ms_i64_div_s(int64_t a, int64_t b) {
    if (__builtin_expect(b == 0 || (a == INT64_MIN && b == -1), 0)) __ms_trap();
    return a / b;
}
static inline int64_t  ms_i64_rem_s(int64_t a, int64_t b) {
    if (__builtin_expect(b == 0, 0)) __ms_trap();
    if (__builtin_expect(a == INT64_MIN && b == -1, 0)) return 0;
    return a % b;
}
static inline uint64_t ms_i64_div_u(uint64_t a, uint64_t b) {
    if (__builtin_expect(b == 0u, 0)) __ms_trap();
    return a / b;
}
static inline uint64_t ms_i64_rem_u(uint64_t a, uint64_t b) {
    if (__builtin_expect(b == 0u, 0)) __ms_trap();
    return a % b;
}
static inline int64_t ms_i64_shr_s(int64_t a, int64_t b) {
    uint64_t ua = (uint64_t)a;
    uint32_t sh = ((uint32_t)b) & 63u;
    uint64_t m = 0ULL - (ua >> 63);
    return (int64_t)((ua >> sh) | (m ^ (m >> sh)));
}

/* ================= WASM-Exact Float Min/Max Helpers ================= */
static inline double ms_f64_min(double a, double b) {
    if (a != a || b != b) return a + b;
    if (a == 0.0 && b == 0.0) return ((ms_f64_to_bits(a) | ms_f64_to_bits(b)) & 0x8000000000000000ULL) ? -0.0 : 0.0;
    return (a < b) ? a : b;
}
static inline double ms_f64_max(double a, double b) {
    if (a != a || b != b) return a + b;
    if (a == 0.0 && b == 0.0) return ((ms_f64_to_bits(a) & ms_f64_to_bits(b)) & 0x8000000000000000ULL) ? -0.0 : 0.0;
    return (a > b) ? a : b;
}
static inline float ms_f32_min(float a, float b) {
    if (a != a || b != b) return a + b;
    if (a == 0.0f && b == 0.0f) return ((ms_f32_to_bits(a) | ms_f32_to_bits(b)) & 0x80000000u) ? -0.0f : 0.0f;
    return (a < b) ? a : b;
}
static inline float ms_f32_max(float a, float b) {
    if (a != a || b != b) return a + b;
    if (a == 0.0f && b == 0.0f) return ((ms_f32_to_bits(a) & ms_f32_to_bits(b)) & 0x80000000u) ? -0.0f : 0.0f;
    return (a > b) ? a : b;
}

/* ================= 128-bit SIMD Helpers ================= */
static inline ms_f32x4 ms_f32x4_splat(float x) { ms_f32x4 r = { x, x, x, x }; return r; }
static inline ms_f64x2 ms_f64x2_splat(double x) { ms_f64x2 r = { x, x }; return r; }
static inline ms_i32x4 ms_i32x4_splat(int32_t x) { ms_i32x4 r = { x, x, x, x }; return r; }

static inline ms_f32x4 ms_f32x4_add(ms_f32x4 a, ms_f32x4 b) { return a + b; }
static inline ms_f32x4 ms_f32x4_sub(ms_f32x4 a, ms_f32x4 b) { return a - b; }
static inline ms_f32x4 ms_f32x4_mul(ms_f32x4 a, ms_f32x4 b) { return a * b; }
static inline ms_f32x4 ms_f32x4_div(ms_f32x4 a, ms_f32x4 b) { return a / b; }
static inline ms_f32x4 ms_f32x4_min(ms_f32x4 a, ms_f32x4 b) {
    ms_f32x4 r = { ms_f32_min(a[0], b[0]), ms_f32_min(a[1], b[1]), ms_f32_min(a[2], b[2]), ms_f32_min(a[3], b[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_max(ms_f32x4 a, ms_f32x4 b) {
    ms_f32x4 r = { ms_f32_max(a[0], b[0]), ms_f32_max(a[1], b[1]), ms_f32_max(a[2], b[2]), ms_f32_max(a[3], b[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_abs(ms_f32x4 a) {
    ms_f32x4 r = { ms_f32_abs(a[0]), ms_f32_abs(a[1]), ms_f32_abs(a[2]), ms_f32_abs(a[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_neg(ms_f32x4 a) { return -a; }
static inline ms_f32x4 ms_f32x4_sqrt(ms_f32x4 a) {
    ms_f32x4 r = { ms_f32_sqrt(a[0]), ms_f32_sqrt(a[1]), ms_f32_sqrt(a[2]), ms_f32_sqrt(a[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_floor(ms_f32x4 a) {
    ms_f32x4 r = { ms_f32_floor(a[0]), ms_f32_floor(a[1]), ms_f32_floor(a[2]), ms_f32_floor(a[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_ceil(ms_f32x4 a) {
    ms_f32x4 r = { ms_f32_ceil(a[0]), ms_f32_ceil(a[1]), ms_f32_ceil(a[2]), ms_f32_ceil(a[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_trunc(ms_f32x4 a) {
    ms_f32x4 r = { ms_f32_trunc(a[0]), ms_f32_trunc(a[1]), ms_f32_trunc(a[2]), ms_f32_trunc(a[3]) };
    return r;
}
static inline ms_f32x4 ms_f32x4_nearest(ms_f32x4 a) {
    ms_f32x4 r = { ms_f32_nearest(a[0]), ms_f32_nearest(a[1]), ms_f32_nearest(a[2]), ms_f32_nearest(a[3]) };
    return r;
}
static inline float ms_f32x4_extract(ms_f32x4 a, int lane) { return a[lane & 3]; }

static inline ms_f64x2 ms_f64x2_add(ms_f64x2 a, ms_f64x2 b) { return a + b; }
static inline ms_f64x2 ms_f64x2_sub(ms_f64x2 a, ms_f64x2 b) { return a - b; }
static inline ms_f64x2 ms_f64x2_mul(ms_f64x2 a, ms_f64x2 b) { return a * b; }
static inline ms_f64x2 ms_f64x2_div(ms_f64x2 a, ms_f64x2 b) { return a / b; }
static inline ms_f64x2 ms_f64x2_min(ms_f64x2 a, ms_f64x2 b) {
    ms_f64x2 r = { ms_f64_min(a[0], b[0]), ms_f64_min(a[1], b[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_max(ms_f64x2 a, ms_f64x2 b) {
    ms_f64x2 r = { ms_f64_max(a[0], b[0]), ms_f64_max(a[1], b[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_abs(ms_f64x2 a) {
    ms_f64x2 r = { ms_f64_abs(a[0]), ms_f64_abs(a[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_neg(ms_f64x2 a) { return -a; }
static inline ms_f64x2 ms_f64x2_sqrt(ms_f64x2 a) {
    ms_f64x2 r = { ms_f64_sqrt(a[0]), ms_f64_sqrt(a[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_floor(ms_f64x2 a) {
    ms_f64x2 r = { ms_f64_floor(a[0]), ms_f64_floor(a[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_ceil(ms_f64x2 a) {
    ms_f64x2 r = { ms_f64_ceil(a[0]), ms_f64_ceil(a[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_trunc(ms_f64x2 a) {
    ms_f64x2 r = { ms_f64_trunc(a[0]), ms_f64_trunc(a[1]) };
    return r;
}
static inline ms_f64x2 ms_f64x2_nearest(ms_f64x2 a) {
    ms_f64x2 r = { ms_f64_nearest(a[0]), ms_f64_nearest(a[1]) };
    return r;
}
static inline double ms_f64x2_extract(ms_f64x2 a, int lane) { return a[lane & 1]; }

static inline ms_i32x4 ms_i32x4_add(ms_i32x4 a, ms_i32x4 b) {
    ms_u32x4 ua, ub, ur;
    ms_i32x4 r;
#ifdef MS_FREESTANDING
    ms_v128_cast_u x; x.i4 = a; ua = x.u4; x.i4 = b; ub = x.u4; ur = ua + ub; x.u4 = ur; r = x.i4;
#else
    __builtin_memcpy(&ua, &a, 16u);
    __builtin_memcpy(&ub, &b, 16u);
    ur = ua + ub;
    __builtin_memcpy(&r, &ur, 16u);
#endif
    return r;
}
static inline ms_i32x4 ms_i32x4_sub(ms_i32x4 a, ms_i32x4 b) {
    ms_u32x4 ua, ub, ur;
    ms_i32x4 r;
#ifdef MS_FREESTANDING
    ms_v128_cast_u x; x.i4 = a; ua = x.u4; x.i4 = b; ub = x.u4; ur = ua - ub; x.u4 = ur; r = x.i4;
#else
    __builtin_memcpy(&ua, &a, 16u);
    __builtin_memcpy(&ub, &b, 16u);
    ur = ua - ub;
    __builtin_memcpy(&r, &ur, 16u);
#endif
    return r;
}
static inline ms_i32x4 ms_i32x4_mul(ms_i32x4 a, ms_i32x4 b) {
    ms_u32x4 ua, ub, ur;
    ms_i32x4 r;
#ifdef MS_FREESTANDING
    ms_v128_cast_u x; x.i4 = a; ua = x.u4; x.i4 = b; ub = x.u4; ur = ua * ub; x.u4 = ur; r = x.i4;
#else
    __builtin_memcpy(&ua, &a, 16u);
    __builtin_memcpy(&ub, &b, 16u);
    ur = ua * ub;
    __builtin_memcpy(&r, &ur, 16u);
#endif
    return r;
}
static inline ms_i32x4 ms_i32x4_and(ms_i32x4 a, ms_i32x4 b) { return a & b; }
static inline ms_i32x4 ms_i32x4_or(ms_i32x4 a, ms_i32x4 b)  { return a | b; }
static inline ms_i32x4 ms_i32x4_xor(ms_i32x4 a, ms_i32x4 b) { return a ^ b; }
static inline ms_i32x4 ms_i32x4_min_s(ms_i32x4 a, ms_i32x4 b) {
    ms_i32x4 r = {
        (a[0] < b[0]) ? a[0] : b[0],
        (a[1] < b[1]) ? a[1] : b[1],
        (a[2] < b[2]) ? a[2] : b[2],
        (a[3] < b[3]) ? a[3] : b[3]
    };
    return r;
}
static inline ms_i32x4 ms_i32x4_max_s(ms_i32x4 a, ms_i32x4 b) {
    ms_i32x4 r = {
        (a[0] > b[0]) ? a[0] : b[0],
        (a[1] > b[1]) ? a[1] : b[1],
        (a[2] > b[2]) ? a[2] : b[2],
        (a[3] > b[3]) ? a[3] : b[3]
    };
    return r;
}
static inline ms_i32x4 ms_i32x4_abs(ms_i32x4 a) {
    ms_i32x4 r = {
        (a[0] < 0) ? (int32_t)(0u - (uint32_t)a[0]) : a[0],
        (a[1] < 0) ? (int32_t)(0u - (uint32_t)a[1]) : a[1],
        (a[2] < 0) ? (int32_t)(0u - (uint32_t)a[2]) : a[2],
        (a[3] < 0) ? (int32_t)(0u - (uint32_t)a[3]) : a[3]
    };
    return r;
}
static inline ms_i32x4 ms_i32x4_neg(ms_i32x4 a) {
    ms_i32x4 r = {
        (int32_t)(0u - (uint32_t)a[0]),
        (int32_t)(0u - (uint32_t)a[1]),
        (int32_t)(0u - (uint32_t)a[2]),
        (int32_t)(0u - (uint32_t)a[3])
    };
    return r;
}
static inline int32_t  ms_i32x4_extract(ms_i32x4 a, int lane) { return a[lane & 3]; }

static inline ms_v128 ms_v128_and(ms_v128 a, ms_v128 b) { return a & b; }
static inline ms_v128 ms_v128_or(ms_v128 a, ms_v128 b)  { return a | b; }
static inline ms_v128 ms_v128_xor(ms_v128 a, ms_v128 b) { return a ^ b; }
static inline ms_v128 ms_v128_not(ms_v128 a)            { return ~a; }

/* ================= Atomic Helpers (__atomic_*) ================= */
#define MS_ATOMIC_LOAD(T, addr)        __atomic_load_n((T *)(__ms_mem + (addr)), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_STORE(T, addr, val)  __atomic_store_n((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_ADD(T, addr, val)    __atomic_fetch_add((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_SUB(T, addr, val)    __atomic_fetch_sub((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_AND(T, addr, val)    __atomic_fetch_and((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_OR(T, addr, val)     __atomic_fetch_or((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_XOR(T, addr, val)    __atomic_fetch_xor((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)
#define MS_ATOMIC_XCHG(T, addr, val)   __atomic_exchange_n((T *)(__ms_mem + (addr)), (T)(val), __ATOMIC_SEQ_CST)

static inline int32_t ms_atomic_cas_i32(uint32_t addr, int32_t exp, int32_t des) {
    __atomic_compare_exchange_n((int32_t *)(__ms_mem + addr), &exp, des, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return exp;
}
static inline int64_t ms_atomic_cas_i64(uint32_t addr, int64_t exp, int64_t des) {
    __atomic_compare_exchange_n((int64_t *)(__ms_mem + addr), &exp, des, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return exp;
}
static inline int32_t ms_atomic_cas_i8(uint32_t addr, int32_t exp, int32_t des) {
    int8_t e = (int8_t)exp;
    __atomic_compare_exchange_n((int8_t *)(__ms_mem + addr), &e, (int8_t)des, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return (int32_t)e;
}
static inline uint32_t ms_atomic_cas_u8(uint32_t addr, uint32_t exp, uint32_t des) {
    uint8_t e = (uint8_t)exp;
    __atomic_compare_exchange_n((uint8_t *)(__ms_mem + addr), &e, (uint8_t)des, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return (uint32_t)e;
}
static inline int32_t ms_atomic_cas_i16(uint32_t addr, int32_t exp, int32_t des) {
    int16_t e = (int16_t)exp;
    __atomic_compare_exchange_n((int16_t *)(__ms_mem + addr), &e, (int16_t)des, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return (int32_t)e;
}
static inline uint32_t ms_atomic_cas_u16(uint32_t addr, uint32_t exp, uint32_t des) {
    uint16_t e = (uint16_t)exp;
    __atomic_compare_exchange_n((uint16_t *)(__ms_mem + addr), &e, (uint16_t)des, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
    return (uint32_t)e;
}
static inline int32_t ms_atomic_min_i32(uint32_t addr, int32_t v) {
    int32_t old = __atomic_load_n((int32_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        int32_t des = (v < old) ? v : old;
        if (__atomic_compare_exchange_n((int32_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline uint32_t ms_atomic_min_u32(uint32_t addr, uint32_t v) {
    uint32_t old = __atomic_load_n((uint32_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        uint32_t des = (v < old) ? v : old;
        if (__atomic_compare_exchange_n((uint32_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline int32_t ms_atomic_max_i32(uint32_t addr, int32_t v) {
    int32_t old = __atomic_load_n((int32_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        int32_t des = (v > old) ? v : old;
        if (__atomic_compare_exchange_n((int32_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline uint32_t ms_atomic_max_u32(uint32_t addr, uint32_t v) {
    uint32_t old = __atomic_load_n((uint32_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        uint32_t des = (v > old) ? v : old;
        if (__atomic_compare_exchange_n((uint32_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline int64_t ms_atomic_min_i64(uint32_t addr, int64_t v) {
    int64_t old = __atomic_load_n((int64_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        int64_t des = (v < old) ? v : old;
        if (__atomic_compare_exchange_n((int64_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline uint64_t ms_atomic_min_u64(uint32_t addr, uint64_t v) {
    uint64_t old = __atomic_load_n((uint64_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        uint64_t des = (v < old) ? v : old;
        if (__atomic_compare_exchange_n((uint64_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline int64_t ms_atomic_max_i64(uint32_t addr, int64_t v) {
    int64_t old = __atomic_load_n((int64_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        int64_t des = (v > old) ? v : old;
        if (__atomic_compare_exchange_n((int64_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline uint64_t ms_atomic_max_u64(uint32_t addr, uint64_t v) {
    uint64_t old = __atomic_load_n((uint64_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    for (;;) {
        uint64_t des = (v > old) ? v : old;
        if (__atomic_compare_exchange_n((uint64_t *)(__ms_mem + addr), &old, des, true, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST)) return old;
    }
}
static inline void ms_fence(void) {
    __atomic_thread_fence(__ATOMIC_SEQ_CST);
}

/* ================= Bare-Metal Intrinsics (safe stubs) ================= */
static inline void ms_io_barrier(void) { __atomic_signal_fence(__ATOMIC_SEQ_CST); }
static inline uint32_t ms_inb(uint32_t port) { (void)port; return 0u; }
static inline uint32_t ms_inw(uint32_t port) { (void)port; return 0u; }
static inline uint32_t ms_inl(uint32_t port) { (void)port; return 0u; }
static inline void ms_outb(uint32_t port, uint32_t val) { (void)port; (void)val; }
static inline void ms_outw(uint32_t port, uint32_t val) { (void)port; (void)val; }
static inline void ms_outl(uint32_t port, uint32_t val) { (void)port; (void)val; }
static inline void ms_cli(void) {}
static inline void ms_sti(void) {}
static inline void ms_hlt(void) {}
static inline uint64_t ms_read_cr2(void) { return 0u; }
static inline uint64_t ms_read_cr3(void) { return 0u; }
static inline void ms_write_cr3(uint64_t v) { (void)v; }
static inline void ms_invlpg(uint64_t v) { (void)v; }
static inline uint64_t ms_rdmsr(uint32_t msr) { (void)msr; return 0u; }
static inline void ms_wrmsr(uint32_t msr, uint64_t v) { (void)msr; (void)v; }
static inline uint64_t ms_rdtsc(void) { return 0u; }
static inline void ms_lidt(uint64_t v) { (void)v; }
static inline void ms_lgdt(uint64_t v) { (void)v; }
static inline void ms_ltr(uint32_t v) { (void)v; }
static inline void ms_set_basepri(uint32_t v) { (void)v; }
static inline void ms_int_trigger(uint32_t v) { (void)v; }
static inline int64_t ms_syscall_stub(void) { return -1; }

/* ================= Threads, Wait/Notify, Shadow Stack & Bump ================= */
#ifdef MS_FREESTANDING
static inline int32_t ms_atomic_wait32(uint32_t addr, int32_t exp, int64_t timeout_ns) {
    (void)timeout_ns;
    int32_t cur = __atomic_load_n((int32_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    return (cur != exp) ? 1 : 2;
}
static inline int32_t ms_atomic_wait64(uint32_t addr, int64_t exp, int64_t timeout_ns) {
    (void)timeout_ns;
    int64_t cur = __atomic_load_n((int64_t *)(__ms_mem + addr), __ATOMIC_SEQ_CST);
    return (cur != exp) ? 1 : 2;
}
static inline uint32_t ms_atomic_notify(uint32_t addr, uint32_t count) {
    (void)addr; (void)count;
    return 0u;
}
static inline int32_t ms_thread_id(void) { return 0; }
static inline void ms_thread_yield(void) {}
static inline int32_t ms_thread_spawn(uint32_t f, uint32_t s, uint32_t a) { (void)f; (void)s; (void)a; return -1; }
static inline int32_t ms_thread_join(int32_t tid) { (void)tid; return -1; }
static inline void __ms_join_all_threads(void) {}
static uint32_t __ms_sp = MS_STACK_BASE;
#define __ms_sp_limit MS_STACK_LIMIT
static uint32_t __ms_bump = MS_BUMP_START;
static inline uint32_t ms_bump_alloc(uint32_t sz) {
    uint32_t need = __ms_bump + sz;
    if (need > __ms_mem_pages * 65536u) {
        int32_t gp = (int32_t)((sz + 65535u) >> 16);
        if (gp < 16) gp = 16;
        (void)ms_memory_grow(gp);
    }
    uint32_t p = __ms_bump;
    __ms_bump += sz;
    return p;
}
#else
static pthread_mutex_t __ms_wait_mu[64];
static pthread_cond_t __ms_wait_cv[64];
static uint64_t __ms_wait_gen[64];
static uint32_t __ms_wait_cnt[64];
static pthread_once_t __ms_wait_once = PTHREAD_ONCE_INIT;

static void __ms_wait_init_once(void) {
    for (uint32_t i = 0u; i < 64u; i++) {
        pthread_mutex_init(&__ms_wait_mu[i], NULL);
        pthread_cond_init(&__ms_wait_cv[i], NULL);
        __ms_wait_gen[i] = 0ULL;
        __ms_wait_cnt[i] = 0u;
    }
}

static inline int32_t ms_atomic_wait32(uint32_t a, int32_t expected, int64_t timeout_ns) {
    pthread_once(&__ms_wait_once, __ms_wait_init_once);
    uint32_t b = (a >> 3) & 63u;
    pthread_mutex_lock(&__ms_wait_mu[b]);
    if (MS_ATOMIC_LOAD(int32_t, a) != expected) {
        pthread_mutex_unlock(&__ms_wait_mu[b]);
        return 1;
    }
    if (timeout_ns == 0) {
        pthread_mutex_unlock(&__ms_wait_mu[b]);
        return 2;
    }
    uint64_t g = __ms_wait_gen[b];
    __ms_wait_cnt[b]++;
    int32_t rc = 0;
    if (timeout_ns < 0) {
        while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int32_t, a) == expected) {
            pthread_cond_wait(&__ms_wait_cv[b], &__ms_wait_mu[b]);
        }
    } else {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        int64_t add_sec = timeout_ns / 1000000000LL;
        int64_t add_nsec = timeout_ns % 1000000000LL;
        if (add_sec > 31536000LL) { add_sec = 31536000LL; add_nsec = 0; }
        ts.tv_nsec += (long)add_nsec;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }
        ts.tv_sec += (time_t)add_sec;
        while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int32_t, a) == expected) {
            if (pthread_cond_timedwait(&__ms_wait_cv[b], &__ms_wait_mu[b], &ts) == ETIMEDOUT) {
                rc = 2;
                break;
            }
        }
    }
    __ms_wait_cnt[b]--;
    pthread_mutex_unlock(&__ms_wait_mu[b]);
    return rc;
}

static inline int32_t ms_atomic_wait64(uint32_t a, int64_t expected, int64_t timeout_ns) {
    pthread_once(&__ms_wait_once, __ms_wait_init_once);
    uint32_t b = (a >> 3) & 63u;
    pthread_mutex_lock(&__ms_wait_mu[b]);
    if (MS_ATOMIC_LOAD(int64_t, a) != expected) {
        pthread_mutex_unlock(&__ms_wait_mu[b]);
        return 1;
    }
    if (timeout_ns == 0) {
        pthread_mutex_unlock(&__ms_wait_mu[b]);
        return 2;
    }
    uint64_t g = __ms_wait_gen[b];
    __ms_wait_cnt[b]++;
    int32_t rc = 0;
    if (timeout_ns < 0) {
        while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int64_t, a) == expected) {
            pthread_cond_wait(&__ms_wait_cv[b], &__ms_wait_mu[b]);
        }
    } else {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        int64_t add_sec = timeout_ns / 1000000000LL;
        int64_t add_nsec = timeout_ns % 1000000000LL;
        if (add_sec > 31536000LL) { add_sec = 31536000LL; add_nsec = 0; }
        ts.tv_nsec += (long)add_nsec;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }
        ts.tv_sec += (time_t)add_sec;
        while (__ms_wait_gen[b] == g && MS_ATOMIC_LOAD(int64_t, a) == expected) {
            if (pthread_cond_timedwait(&__ms_wait_cv[b], &__ms_wait_mu[b], &ts) == ETIMEDOUT) {
                rc = 2;
                break;
            }
        }
    }
    __ms_wait_cnt[b]--;
    pthread_mutex_unlock(&__ms_wait_mu[b]);
    return rc;
}

static inline uint32_t ms_atomic_notify(uint32_t a, uint32_t count) {
    if (count == 0u) return 0u;
    pthread_once(&__ms_wait_once, __ms_wait_init_once);
    uint32_t b = (a >> 3) & 63u;
    pthread_mutex_lock(&__ms_wait_mu[b]);
    __ms_wait_gen[b]++;
    uint32_t w = __ms_wait_cnt[b];
    pthread_cond_broadcast(&__ms_wait_cv[b]);
    pthread_mutex_unlock(&__ms_wait_mu[b]);
    return (w < count) ? w : count;
}

static _Thread_local uint32_t __ms_sp = MS_STACK_BASE;
static _Thread_local uint32_t __ms_sp_limit = MS_STACK_LIMIT;
static _Thread_local int32_t __ms_tid = 0;

static inline int32_t ms_thread_id(void) { return __ms_tid; }
static inline void ms_thread_yield(void) { (void)sched_yield(); }

static uint32_t __ms_bump = MS_BUMP_START;
static inline uint32_t ms_bump_alloc(uint32_t sz) {
    uint32_t p = __atomic_fetch_add(&__ms_bump, sz, __ATOMIC_SEQ_CST);
    uint32_t need = p + sz;
    if (need > __atomic_load_n(&__ms_mem_pages, __ATOMIC_SEQ_CST) * 65536u) {
        pthread_mutex_lock(&__ms_mem_mu);
        if (need > __ms_mem_pages * 65536u) {
            uint32_t cur = __ms_mem_pages;
            uint32_t target = (need + 65535u) >> 16;
            uint32_t grow = (target > cur) ? (target - cur) : 16u;
            if (grow < 16u) grow = 16u;
            if (grow <= 65536u - cur) {
                uint32_t next = cur + grow;
                if (__ms_mem_is_mmap) {
                    __ms_mem_pages = next;
                } else {
                    uint8_t *nm = (uint8_t *)realloc(__ms_mem, (size_t)next * 65536u);
                    if (nm != NULL) {
                        memset(nm + (size_t)cur * 65536u, 0, (size_t)grow * 65536u);
                        __ms_mem = nm;
                        __ms_mem_pages = next;
                    }
                }
            }
        }
        pthread_mutex_unlock(&__ms_mem_mu);
    }
    return p;
}

/* Hosted pthread worker pool (mirrors code emitted by `c23.ms` after `__ms_fn_table`).
 * Define `MS_ENABLE_THREAD_SPAWN` after declaring `__ms_fn_table[MS_FN_TABLE_LEN]` to enable.
 */
#ifdef MS_ENABLE_THREAD_SPAWN
static pthread_t __ms_threads[MS_MAX_WORKERS];
static bool __ms_thread_active[MS_MAX_WORKERS];
static uint32_t __ms_next_tid = 1u;
static pthread_mutex_t __ms_thread_mu = PTHREAD_MUTEX_INITIALIZER;
typedef struct {
    uint32_t fn_idx;
    uint32_t arg;
    uint32_t sp_base;
    uint32_t sp_limit;
    int32_t tid;
} ms_thread_start_t;

static void *__ms_thread_trampoline(void *p) {
    ms_thread_start_t cfg = *(ms_thread_start_t *)p;
    free(p);
    __ms_tid = cfg.tid;
    __ms_sp = cfg.sp_base;
    __ms_sp_limit = cfg.sp_limit;
    if (cfg.fn_idx < MS_FN_TABLE_LEN && __ms_fn_table[cfg.fn_idx] != NULL) {
        ((void (*)(uint32_t))__ms_fn_table[cfg.fn_idx])(cfg.arg);
    }
    return NULL;
}

static int32_t ms_thread_spawn(uint32_t fn_idx, uint32_t stack_top, uint32_t arg) {
    __ms_ensure_mem();
    pthread_mutex_lock(&__ms_thread_mu);
    uint32_t slot = __ms_next_tid - 1u;
    if (slot >= MS_MAX_WORKERS) {
        pthread_mutex_unlock(&__ms_thread_mu);
        return -1;
    }
    ms_thread_start_t *cfg = (ms_thread_start_t *)malloc(sizeof(ms_thread_start_t));
    if (cfg == NULL) {
        pthread_mutex_unlock(&__ms_thread_mu);
        return -1;
    }
    int32_t tid = (int32_t)__ms_next_tid++;
    cfg->fn_idx = fn_idx;
    cfg->arg = arg;
    cfg->tid = tid;
    if (stack_top == 0u) {
        cfg->sp_base = MS_STACK_LIMIT + slot * MS_WORKER_STACK_SIZE;
        cfg->sp_limit = MS_STACK_LIMIT + (slot + 1u) * MS_WORKER_STACK_SIZE;
    } else {
        cfg->sp_limit = stack_top;
        cfg->sp_base = (stack_top >= MS_WORKER_STACK_SIZE) ? (stack_top - MS_WORKER_STACK_SIZE) : 0u;
    }
    __ms_thread_active[slot] = true;
    int rc = pthread_create(&__ms_threads[slot], NULL, __ms_thread_trampoline, cfg);
    if (rc != 0) {
        __ms_thread_active[slot] = false;
        free(cfg);
        pthread_mutex_unlock(&__ms_thread_mu);
        return -1;
    }
    pthread_mutex_unlock(&__ms_thread_mu);
    return tid;
}

static int32_t ms_thread_join(int32_t tid) {
    if (tid <= 0 || (uint32_t)tid > MS_MAX_WORKERS) return -1;
    uint32_t slot = (uint32_t)(tid - 1);
    pthread_t th;
    bool active = false;
    pthread_mutex_lock(&__ms_thread_mu);
    if (__ms_thread_active[slot]) {
        th = __ms_threads[slot];
        __ms_thread_active[slot] = false;
        active = true;
    }
    pthread_mutex_unlock(&__ms_thread_mu);
    if (!active) return -1;
    return pthread_join(th, NULL) == 0 ? 0 : -1;
}

static void __ms_join_all_threads(void) {
    pthread_t to_join[MS_MAX_WORKERS];
    uint32_t n = 0u;
    pthread_mutex_lock(&__ms_thread_mu);
    for (uint32_t i = 0u; i < MS_MAX_WORKERS; i++) {
        if (__ms_thread_active[i]) {
            to_join[n++] = __ms_threads[i];
            __ms_thread_active[i] = false;
        }
    }
    __ms_next_tid = 1u;
    pthread_mutex_unlock(&__ms_thread_mu);
    for (uint32_t i = 0u; i < n; i++) (void)pthread_join(to_join[i], NULL);
}
#endif
#endif /* MS_FREESTANDING */

#endif /* MODELSCRIPT_C23_RUNTIME_H */
