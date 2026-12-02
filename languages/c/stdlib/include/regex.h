/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <regex.h> — POSIX.1-2017 Regular Expression Matching.
 */
#ifndef _MODELSCRIPT_REGEX_H
#define _MODELSCRIPT_REGEX_H

#include <stddef.h>

typedef long regoff_t;

typedef struct regex_t {
  size_t re_nsub;
  void *_pattern;
} regex_t;

typedef struct regmatch_t {
  regoff_t rm_so;
  regoff_t rm_eo;
} regmatch_t;

#define REG_EXTENDED 1
#define REG_ICASE 2
#define REG_NOSUB 4
#define REG_NEWLINE 8
#define REG_NOMATCH 1

int regcomp(regex_t *preg, const char *regex, int cflags);
int regexec(const regex_t *preg, const char *string, size_t nmatch, regmatch_t pmatch[], int eflags);
size_t regerror(int errcode, const regex_t *preg, char *errbuf, size_t errbuf_size);
void regfree(regex_t *preg);

#endif /* _MODELSCRIPT_REGEX_H */
