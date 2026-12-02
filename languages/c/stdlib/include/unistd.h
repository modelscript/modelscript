/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <unistd.h> — POSIX.1-2017 Standard Symbolic Constants and System Calls.
 */
#ifndef _MODELSCRIPT_UNISTD_H
#define _MODELSCRIPT_UNISTD_H

#include <stddef.h>
#include <sys/types.h>

#define STDIN_FILENO 0
#define STDOUT_FILENO 1
#define STDERR_FILENO 2

#define F_OK 0
#define X_OK 1
#define W_OK 2
#define R_OK 4

#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2

ssize_t read(int fd, void *buf, size_t count);
ssize_t write(int fd, const void *buf, size_t count);
int close(int fd);
off_t lseek(int fd, off_t offset, int whence);

unsigned int sleep(unsigned int seconds);
int usleep(useconds_t usec);

pid_t getpid(void);
pid_t getppid(void);
int isatty(int fd);
int access(const char *pathname, int mode);
int unlink(const char *pathname);
char *getcwd(char *buf, size_t size);
int chdir(const char *path);
pid_t fork(void);
int pipe(int pipefd[2]);
int dup(int oldfd);
int dup2(int oldfd, int newfd);

#endif /* _MODELSCRIPT_UNISTD_H */
