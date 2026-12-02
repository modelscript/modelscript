/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <strings.h> — POSIX.1-2017 Case-Insensitive String & Bit Operations.
 */
#ifndef _MODELSCRIPT_STRINGS_H
#define _MODELSCRIPT_STRINGS_H

#include <stddef.h>

int strcasecmp(const char *s1, const char *s2);
int strncasecmp(const char *s1, const char *s2, size_t n);
void bzero(void *s, size_t n);
void bcopy(const void *src, void *dest, size_t n);
int bcmp(const void *s1, const void *s2, size_t n);
int ffs(int i);

#endif /* _MODELSCRIPT_STRINGS_H */
