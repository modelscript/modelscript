/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <poll.h> — POSIX.1-2017 Definitions for the poll() Function.
 */
#ifndef _MODELSCRIPT_POLL_H
#define _MODELSCRIPT_POLL_H

typedef unsigned long nfds_t;

struct pollfd {
  int fd;
  short events;
  short revents;
};

#define POLLIN 0x0001
#define POLLPRI 0x0002
#define POLLOUT 0x0004
#define POLLERR 0x0008
#define POLLHUP 0x0010
#define POLLNVAL 0x0020

int poll(struct pollfd *fds, nfds_t nfds, int timeout);

#endif /* _MODELSCRIPT_POLL_H */
