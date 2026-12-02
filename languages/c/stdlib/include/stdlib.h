/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <stdlib.h> — ISO C11 General Utilities (Memory, Conversion, Random, Process).
 */
#ifndef _MODELSCRIPT_STDLIB_H
#define _MODELSCRIPT_STDLIB_H

#include <stddef.h>

typedef struct div_t {
  int quot;
  int rem;
} div_t;

typedef struct ldiv_t {
  long quot;
  long rem;
} ldiv_t;

#define EXIT_SUCCESS 0
#define EXIT_FAILURE 1
#define RAND_MAX 2147483647

void *malloc(size_t size);
void *calloc(size_t nmemb, size_t size);
void *realloc(void *ptr, size_t size);
void free(void *ptr);

int atoi(const char *nptr);
long atol(const char *nptr);
long long atoll(const char *nptr);
double atof(const char *nptr);
long strtol(const char *nptr, char **endptr, int base);
unsigned long strtoul(const char *nptr, char **endptr, int base);
long long strtoll(const char *nptr, char **endptr, int base);
unsigned long long strtoull(const char *nptr, char **endptr, int base);
double strtod(const char *nptr, char **endptr);
float strtof(const char *nptr, char **endptr);

int rand(void);
void srand(unsigned int seed);

int abs(int j);
long labs(long j);
long long llabs(long long j);
div_t div(int numer, int denom);
ldiv_t ldiv(long numer, long denom);

void exit(int status);
void _Exit(int status);
void abort(void);
int atexit(void (*func)(void));
char *getenv(const char *name);

void qsort(void *base, size_t nmemb, size_t size, int (*compar)(const void *, const void *));
void *bsearch(const void *key, const void *base, size_t nmemb, size_t size, int (*compar)(const void *, const void *));

#endif /* _MODELSCRIPT_STDLIB_H */
