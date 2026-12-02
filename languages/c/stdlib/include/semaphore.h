/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <semaphore.h> — POSIX.1-2017 Semaphores.
 */
#ifndef _MODELSCRIPT_SEMAPHORE_H
#define _MODELSCRIPT_SEMAPHORE_H

typedef struct sem_t {
  int _value;
  int _pshared;
} sem_t;

#define SEM_FAILED ((sem_t *)0)

int sem_init(sem_t *sem, int pshared, unsigned int value);
int sem_destroy(sem_t *sem);
int sem_wait(sem_t *sem);
int sem_trywait(sem_t *sem);
int sem_post(sem_t *sem);
int sem_getvalue(sem_t *sem, int *sval);

#endif /* _MODELSCRIPT_SEMAPHORE_H */
