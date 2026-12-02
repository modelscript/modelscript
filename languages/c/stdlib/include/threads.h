/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <threads.h> — ISO C11 Threads, Mutexes, and Condition Variables.
 */
#ifndef _MODELSCRIPT_THREADS_H
#define _MODELSCRIPT_THREADS_H

#include <time.h>

typedef unsigned long thrd_t;
typedef int (*thrd_start_t)(void *);

typedef struct mtx_t {
  int _locked;
  int _type;
} mtx_t;

typedef struct cnd_t {
  int _waiters;
  int _seq;
} cnd_t;

enum {
  thrd_success = 0,
  thrd_busy = 1,
  thrd_error = 2,
  thrd_nomem = 3,
  thrd_timedout = 4
};

enum {
  mtx_plain = 0,
  mtx_recursive = 1,
  mtx_timed = 2
};

int thrd_create(thrd_t *thr, thrd_start_t func, void *arg);
int thrd_join(thrd_t thr, int *res);
int thrd_detach(thrd_t thr);
thrd_t thrd_current(void);
void thrd_yield(void);
void thrd_exit(int res);
int thrd_sleep(const struct timespec *duration, struct timespec *remaining);

int mtx_init(mtx_t *mtx, int type);
int mtx_lock(mtx_t *mtx);
int mtx_trylock(mtx_t *mtx);
int mtx_unlock(mtx_t *mtx);
void mtx_destroy(mtx_t *mtx);

int cnd_init(cnd_t *cond);
int cnd_signal(cnd_t *cond);
int cnd_broadcast(cnd_t *cond);
int cnd_wait(cnd_t *cond, mtx_t *mtx);
void cnd_destroy(cnd_t *cond);

#endif /* _MODELSCRIPT_THREADS_H */
