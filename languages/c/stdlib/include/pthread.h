/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <pthread.h> — POSIX.1-2017 Threads and Synchronization Primitives.
 */
#ifndef _MODELSCRIPT_PTHREAD_H
#define _MODELSCRIPT_PTHREAD_H

#include <stddef.h>
#include <sys/types.h>

typedef unsigned long pthread_t;

typedef struct pthread_attr_t {
  int _flags;
  size_t _stacksize;
} pthread_attr_t;

typedef struct pthread_mutex_t {
  int _locked;
  int _owner;
} pthread_mutex_t;

typedef struct pthread_mutexattr_t {
  int _type;
} pthread_mutexattr_t;

typedef struct pthread_cond_t {
  int _waiters;
  int _seq;
} pthread_cond_t;

typedef struct pthread_condattr_t {
  int _flags;
} pthread_condattr_t;

#define PTHREAD_MUTEX_INITIALIZER {0, 0}
#define PTHREAD_COND_INITIALIZER {0, 0}
#define PTHREAD_CREATE_JOINABLE 0
#define PTHREAD_CREATE_DETACHED 1

int pthread_create(pthread_t *thread, const pthread_attr_t *attr, void *(*start_routine)(void *), void *arg);
int pthread_join(pthread_t thread, void **retval);
int pthread_detach(pthread_t thread);
pthread_t pthread_self(void);
void pthread_exit(void *retval);

int pthread_mutex_init(pthread_mutex_t *mutex, const pthread_mutexattr_t *attr);
int pthread_mutex_destroy(pthread_mutex_t *mutex);
int pthread_mutex_lock(pthread_mutex_t *mutex);
int pthread_mutex_trylock(pthread_mutex_t *mutex);
int pthread_mutex_unlock(pthread_mutex_t *mutex);

int pthread_cond_init(pthread_cond_t *cond, const pthread_condattr_t *attr);
int pthread_cond_destroy(pthread_cond_t *cond);
int pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex);
int pthread_cond_signal(pthread_cond_t *cond);
int pthread_cond_broadcast(pthread_cond_t *cond);

#endif /* _MODELSCRIPT_PTHREAD_H */
