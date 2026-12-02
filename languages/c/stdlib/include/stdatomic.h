/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <stdatomic.h> — ISO C11 Atomic Operations.
 */
#ifndef _MODELSCRIPT_STDATOMIC_H
#define _MODELSCRIPT_STDATOMIC_H

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

typedef enum memory_order {
  memory_order_relaxed = 0,
  memory_order_consume = 1,
  memory_order_acquire = 2,
  memory_order_release = 3,
  memory_order_acq_rel = 4,
  memory_order_seq_cst = 5
} memory_order;

typedef _Atomic(bool) atomic_bool;
typedef _Atomic(int) atomic_int;
typedef _Atomic(unsigned int) atomic_uint;
typedef _Atomic(long) atomic_long;
typedef _Atomic(size_t) atomic_size_t;

int atomic_load(const volatile atomic_int *obj);
void atomic_store(volatile atomic_int *obj, int desired);
int atomic_exchange(volatile atomic_int *obj, int desired);
int atomic_fetch_add(volatile atomic_int *obj, int arg);
int atomic_fetch_sub(volatile atomic_int *obj, int arg);
int atomic_fetch_or(volatile atomic_int *obj, int arg);
int atomic_fetch_and(volatile atomic_int *obj, int arg);
int atomic_fetch_xor(volatile atomic_int *obj, int arg);
void atomic_thread_fence(memory_order order);

#endif /* _MODELSCRIPT_STDATOMIC_H */
