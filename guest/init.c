#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/capability.h>
#include <linux/vm_sockets.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define VSOCK_PORT 5200
#define MAX_CAPTURE (256 * 1024)
/* First word of every request. Keep in step with src/sandbox/firecracker.ts. */
#define REQUEST_MAGIC 0x54464632u
/* Exit code for "the guest could not run the command"; real ones are 0..255. */
#define EXIT_GUEST_ERROR (-1)

static uint64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static int read_exact(int fd, void *buf, size_t n) {
  uint8_t *p = (uint8_t *)buf;
  size_t got = 0;
  while (got < n) {
    ssize_t r = read(fd, p + got, n - got);
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (r == 0) return -1;
    got += (size_t)r;
  }
  return 0;
}

static int write_exact(int fd, const void *buf, size_t n) {
  const uint8_t *p = (const uint8_t *)buf;
  size_t sent = 0;
  while (sent < n) {
    ssize_t w = write(fd, p + sent, n - sent);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    sent += (size_t)w;
  }
  return 0;
}

static int read_u32(int fd, uint32_t *out) {
  uint32_t net = 0;
  if (read_exact(fd, &net, 4) < 0) return -1;
  *out = ntohl(net);
  return 0;
}

static int write_u32(int fd, uint32_t val) {
  uint32_t net = htonl(val);
  return write_exact(fd, &net, 4);
}

static char *read_str(int fd, uint32_t *out_len) {
  uint32_t len = 0;
  if (read_u32(fd, &len) < 0) return NULL;
  if (len > 32 * 1024 * 1024) return NULL;
  char *s = (char *)malloc((size_t)len + 1);
  if (!s) return NULL;
  if (len > 0 && read_exact(fd, s, len) < 0) {
    free(s);
    return NULL;
  }
  s[len] = '\0';
  if (out_len) *out_len = len;
  return s;
}

static int mkdir_p(const char *path) {
  char tmp[4096];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(tmp)) {
    errno = ENAMETOOLONG;
    return -1;
  }
  memcpy(tmp, path, len + 1);
  for (char *p = tmp + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      if (mkdir(tmp, 0755) < 0 && errno != EEXIST) return -1;
      *p = '/';
    }
  }
  return mkdir(tmp, 0755) < 0 && errno != EEXIST ? -1 : 0;
}

/* Relative, with no ".." segment. Names like "fix..data.ts" are fine. */
static int is_safe_rel_path(const char *rel) {
  if (rel[0] == '\0' || rel[0] == '/') return 0;
  for (const char *p = rel; p; p = strchr(p, '/')) {
    if (*p == '/') p++;
    if (p[0] == '.' && p[1] == '.' && (p[2] == '/' || p[2] == '\0')) return 0;
  }
  return 1;
}

static int write_file(const char *rel, const char *data, size_t len) {
  char full[4096];
  if (!is_safe_rel_path(rel)) {
    errno = EINVAL;
    return -1;
  }
  int n = snprintf(full, sizeof(full), "/work/run/%s", rel);
  if (n < 0 || (size_t)n >= sizeof(full)) {
    errno = ENAMETOOLONG;
    return -1;
  }
  char *slash = strrchr(full, '/');
  *slash = '\0';
  if (mkdir_p(full) < 0) return -1;
  *slash = '/';
  int f = open(full, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (f < 0) return -1;
  int rc = write_exact(f, data, len);
  int saved = errno;
  close(f);
  errno = saved;
  return rc;
}

static void send_response(int cfd, int32_t exit_code, uint32_t dur_ms,
                          const char *out, size_t out_len, const char *err,
                          size_t err_len) {
  if (write_u32(cfd, (uint32_t)exit_code) < 0 || write_u32(cfd, dur_ms) < 0 ||
      write_u32(cfd, (uint32_t)out_len) < 0 ||
      write_exact(cfd, out, out_len) < 0 ||
      write_u32(cfd, (uint32_t)err_len) < 0 ||
      write_exact(cfd, err, err_len) < 0) {
    perror("[testfaf-guest] sending the response");
  }
}

static void send_error(int cfd, const char *msg) {
  send_response(cfd, EXIT_GUEST_ERROR, 0, NULL, 0, msg, strlen(msg));
}

static void rm_rf_work(void) {
  pid_t pid = fork();
  if (pid == 0) {
    execl("/bin/rm", "rm", "-rf", "/work/run", (char *)NULL);
    _exit(0);
  }
  if (pid > 0) {
    waitpid(pid, NULL, 0);
  }
}

struct buf_t {
  char *data;
  size_t len;
  size_t cap;
};

static void buf_append(struct buf_t *b, const char *src, size_t n) {
  if (b->len >= MAX_CAPTURE) return;
  if (b->len + n > MAX_CAPTURE) n = MAX_CAPTURE - b->len;
  if (b->len + n > b->cap) {
    size_t ncap = b->cap ? b->cap * 2 : 4096;
    while (ncap < b->len + n) ncap *= 2;
    if (ncap > MAX_CAPTURE) ncap = MAX_CAPTURE;
    char *nd = (char *)realloc(b->data, ncap);
    if (!nd) return;
    b->data = nd;
    b->cap = ncap;
  }
  memcpy(b->data + b->len, src, n);
  b->len += n;
}

static void handle_client(int cfd) {
  uint32_t argc = 0, envc = 0, timeout_ms = 30000, file_count = 0;
  uint32_t magic = 0, time_hi = 0, time_lo = 0;
  char **argv = NULL;
  char **envv = NULL;
  char setup_err[512] = "";

  if (read_u32(cfd, &magic) < 0) return;
  if (magic != REQUEST_MAGIC) {
    send_error(cfd, "rootfs.ext4 and testfaf speak different protocol versions; rebuild the rootfs");
    return;
  }

  /* A restored VM wakes with the clock of the moment the snapshot was taken. */
  if (read_u32(cfd, &time_hi) < 0 || read_u32(cfd, &time_lo) < 0) return;
  uint64_t unix_ms = ((uint64_t)time_hi << 32) | time_lo;
  struct timespec now = {.tv_sec = (time_t)(unix_ms / 1000),
                         .tv_nsec = (long)(unix_ms % 1000) * 1000000L};
  if (clock_settime(CLOCK_REALTIME, &now) < 0) {
    snprintf(setup_err, sizeof(setup_err), "could not set the clock: %s",
             strerror(errno));
  }

  if (read_u32(cfd, &argc) < 0 || argc == 0 || argc > 1024) return;
  argv = (char **)calloc(argc + 1, sizeof(char *));
  if (!argv) return;
  for (uint32_t i = 0; i < argc; i++) {
    argv[i] = read_str(cfd, NULL);
    if (!argv[i]) goto cleanup;
  }

  if (read_u32(cfd, &envc) < 0 || envc > 1024) goto cleanup;
  envv = (char **)calloc(envc + 1, sizeof(char *));
  if (!envv) goto cleanup;
  for (uint32_t i = 0; i < envc; i++) {
    envv[i] = read_str(cfd, NULL);
    if (!envv[i]) goto cleanup;
  }

  if (read_u32(cfd, &timeout_ms) < 0) goto cleanup;
  if (timeout_ms == 0) timeout_ms = 30000;

  if (read_u32(cfd, &file_count) < 0 || file_count > 100000) goto cleanup;

  rm_rf_work();
  if (mkdir_p("/work/run") < 0 && !setup_err[0]) {
    snprintf(setup_err, sizeof(setup_err), "could not create /work/run: %s",
             strerror(errno));
  }

  /* After an error, keep reading so the host can finish sending and see it. */
  for (uint32_t i = 0; i < file_count; i++) {
    uint32_t path_len = 0, data_len = 0;
    char *rel = read_str(cfd, &path_len);
    if (!rel) goto cleanup;
    char *data = read_str(cfd, &data_len);
    if (!data) {
      free(rel);
      goto cleanup;
    }

    if (!setup_err[0] && write_file(rel, data, data_len) < 0) {
      snprintf(setup_err, sizeof(setup_err), "could not write %.300s: %s", rel,
               strerror(errno));
    }
    free(rel);
    free(data);
  }

  if (setup_err[0]) {
    send_error(cfd, setup_err);
    goto cleanup;
  }

  int out_pipe[2], err_pipe[2];
  if (pipe2(out_pipe, O_CLOEXEC) < 0) goto cleanup;
  if (pipe2(err_pipe, O_CLOEXEC) < 0) {
    close(out_pipe[0]);
    close(out_pipe[1]);
    goto cleanup;
  }

  uint64_t t0 = now_ms();
  pid_t child = fork();
  if (child < 0) {
    snprintf(setup_err, sizeof(setup_err), "fork failed: %s", strerror(errno));
    for (int i = 0; i < 2; i++) {
      close(out_pipe[i]);
      close(err_pipe[i]);
    }
    send_error(cfd, setup_err);
    goto cleanup;
  }
  if (child == 0) {
    setsid();
    /* Init's sockets are CLOEXEC. Without this capability the tests, which run
     * as root, cannot take them back from init (pidfd_getfd, ptrace, /proc/1/mem). */
    if (prctl(PR_CAPBSET_DROP, CAP_SYS_PTRACE, 0, 0, 0) < 0) {
      perror("prctl(PR_CAPBSET_DROP)");
      _exit(127);
    }
    dup2(out_pipe[1], STDOUT_FILENO);
    dup2(err_pipe[1], STDERR_FILENO);

    if (chdir("/work/run") < 0) {
      perror("chdir(/work/run)");
      _exit(127);
    }
    setenv("PATH", "/usr/local/bin:/usr/bin:/bin", 1);
    setenv("HOME", "/tmp", 1);
    setenv("TMPDIR", "/tmp", 1);
    setenv("CI", "1", 1);
    for (uint32_t i = 0; i < envc; i++) {
      putenv(envv[i]);
    }
    execvp(argv[0], argv);
    fprintf(stderr, "execvp(%s) failed: %s\n", argv[0], strerror(errno));
    _exit(127);
  }

  close(out_pipe[1]);
  close(err_pipe[1]);
  fcntl(out_pipe[0], F_SETFL, O_NONBLOCK);
  fcntl(err_pipe[0], F_SETFL, O_NONBLOCK);

  struct buf_t out_buf = {0}, err_buf = {0};
  int out_open = 1, err_open = 1;
  int timed_out = 0;

  while (out_open || err_open) {
    uint64_t elapsed = now_ms() - t0;
    if (elapsed >= timeout_ms) {
      timed_out = 1;
      break;
    }
    uint64_t left = timeout_ms - elapsed;
    int wait_ms = left > 200 ? 200 : (int)left;

    struct pollfd fds[2];
    int nfds = 0;
    if (out_open) {
      fds[nfds].fd = out_pipe[0];
      fds[nfds].events = POLLIN | POLLHUP;
      nfds++;
    }
    if (err_open) {
      fds[nfds].fd = err_pipe[0];
      fds[nfds].events = POLLIN | POLLHUP;
      nfds++;
    }

    int pr = poll(fds, (nfds_t)nfds, wait_ms);
    if (pr < 0 && errno == EINTR) continue;

    char tmp[4096];
    if (out_open) {
      for (;;) {
        ssize_t r = read(out_pipe[0], tmp, sizeof(tmp));
        if (r > 0) {
          buf_append(&out_buf, tmp, (size_t)r);
        } else if (r == 0) {
          out_open = 0;
          break;
        } else {
          if (errno != EAGAIN && errno != EWOULDBLOCK) out_open = 0;
          break;
        }
      }
    }
    if (err_open) {
      for (;;) {
        ssize_t r = read(err_pipe[0], tmp, sizeof(tmp));
        if (r > 0) {
          buf_append(&err_buf, tmp, (size_t)r);
        } else if (r == 0) {
          err_open = 0;
          break;
        } else {
          if (errno != EAGAIN && errno != EWOULDBLOCK) err_open = 0;
          break;
        }
      }
    }
  }

  close(out_pipe[0]);
  close(err_pipe[0]);

  int status = 0;
  /* A command can close its output and keep running. */
  while (!timed_out && waitpid(child, &status, WNOHANG) == 0) {
    if (now_ms() - t0 >= timeout_ms) timed_out = 1;
    else usleep(1000);
  }
  /* As PID 1 this reaches every other process, so nothing the tests started is
   * still running when the result is sent. */
  kill(-1, SIGKILL);
  while (waitpid(-1, NULL, 0) > 0 || errno == EINTR) {
  }
  uint32_t dur_ms = (uint32_t)(now_ms() - t0);
  int32_t exit_code = timed_out
                          ? 124
                          : (WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));

  send_response(cfd, exit_code, dur_ms, out_buf.data, out_buf.len, err_buf.data,
                err_buf.len);

  free(out_buf.data);
  free(err_buf.data);

cleanup:
  if (argv) {
    for (uint32_t i = 0; i < argc; i++) free(argv[i]);
    free(argv);
  }
  if (envv) {
    for (uint32_t i = 0; i < envc; i++) free(envv[i]);
    free(envv);
  }
  rm_rf_work();
}

int main(void) {
  if (getpid() != 1) {
    fprintf(stderr, "testfaf-init only runs as PID 1 of a microVM\n");
    return 1;
  }
  signal(SIGPIPE, SIG_IGN);

  mkdir("/proc", 0755);
  mkdir("/sys", 0755);
  mkdir("/dev", 0755);
  mkdir("/tmp", 01777);
  mkdir("/work", 0755);

  mount("proc", "/proc", "proc", 0, NULL);
  mount("sysfs", "/sys", "sysfs", 0, NULL);
  mount("devtmpfs", "/dev", "devtmpfs", 0, NULL);
  mount("tmpfs", "/tmp", "tmpfs", 0, "size=256M");
  mount("tmpfs", "/work", "tmpfs", 0, "size=512M");

  setenv("PATH", "/usr/local/bin:/usr/bin:/bin", 1);
  setenv("HOME", "/tmp", 1);
  setenv("TMPDIR", "/tmp", 1);

  int sfd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (sfd < 0) {
    perror("socket(AF_VSOCK)");
    return 1;
  }

  struct sockaddr_vm addr;
  memset(&addr, 0, sizeof(addr));
  addr.svm_family = AF_VSOCK;
  addr.svm_cid = VMADDR_CID_ANY;
  addr.svm_port = VSOCK_PORT;

  if (bind(sfd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("bind(AF_VSOCK)");
    return 1;
  }
  if (listen(sfd, 16) < 0) {
    perror("listen(AF_VSOCK)");
    return 1;
  }

  printf("TESTFAF_GUEST_READY v2\n");
  fflush(stdout);

  for (;;) {
    int cfd = accept4(sfd, NULL, NULL, SOCK_CLOEXEC);
    if (cfd < 0) {
      if (errno == EINTR) continue;
      continue;
    }
    handle_client(cfd);
    close(cfd);
  }
  return 0;
}
