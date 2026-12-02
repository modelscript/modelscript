/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <arpa/inet.h> — POSIX.1-2017 Definitions for Internet Operations.
 */
#ifndef _MODELSCRIPT_ARPA_INET_H
#define _MODELSCRIPT_ARPA_INET_H

#include <netinet/in.h>
#include <sys/socket.h>

in_addr_t inet_addr(const char *cp);
char *inet_ntoa(struct in_addr in);
int inet_pton(int af, const char *src, void *dst);
const char *inet_ntop(int af, const void *src, char *dst, socklen_t size);

#endif /* _MODELSCRIPT_ARPA_INET_H */
