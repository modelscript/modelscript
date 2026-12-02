/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <sys/select.h> — POSIX.1-2017 Synchronous I/O Multiplexing.
 */
#ifndef _MODELSCRIPT_SYS_SELECT_H
#define _MODELSCRIPT_SYS_SELECT_H

#include <sys/types.h>
#include <sys/time.h>

#define FD_SETSIZE 1024

typedef struct fd_set {
  unsigned long fds_bits[16];
} fd_set;

void FD_CLR(int fd, fd_set *set);
int FD_ISSET(int fd, const fd_set *set);
void FD_SET(int fd, fd_set *set);
void FD_ZERO(fd_set *set);

int select(int nfds, fd_set *readfds, fd_set *writefds, fd_set *exceptfds, struct timeval *timeout);

#endif /* _MODELSCRIPT_SYS_SELECT_H */
