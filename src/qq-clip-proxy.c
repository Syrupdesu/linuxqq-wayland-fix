/*
 * qq-clip-proxy：Flatpak 版 QQ 的剪贴板代理，跑在沙盒外。
 *
 *   qq-clip-proxy <监听的 socket> <pid>
 *
 * KWin 6.8 起对沙盒客户端（带 wp_security_context 的连接）隐藏 ext_data_control 等特权接口，
 * 沙盒里的 libqq-clipbridge.so 直连合成器时拿不到剪贴板。这里替它连合成器，把 Wayland 消息
 * 原样来回转发，但只放行剪贴板需要的接口（见 allowed_iface）：
 *   - 合成器 → QQ：registry 里其它接口（录屏、模拟输入、窗口管理……）的通告全部丢掉；
 *   - QQ → 合成器：只能绑定通告过的接口，绑别的就断开。
 * 所以 QQ 得到的只有剪贴板，和 KWin 6.7 及以前一样，不会拿到宿主连接上的其它特权。
 *
 * socket 放在 $XDG_RUNTIME_DIR/app/<app id>/ 下（沙盒内外是同一个目录，别的 Flatpak 程序看不到）。
 * <pid> 退出后本进程跟着退出并删掉 socket。每条连接 fork 一个子进程，任一端断开就结束。
 */
#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#define LOG(...) do { fprintf(stderr, "[qq-clip-proxy] " __VA_ARGS__); fputc('\n', stderr); } while (0)

#define MAX_FDS 28            /* libwayland 一次最多带 28 个 fd */
#define BUF_SIZE (128 * 1024) /* 消息长度字段是 16 位，一条不超过 64 KiB */
#define MAX_REGISTRIES 8
#define MAX_GLOBALS 32

struct stream {
    int from, to;
    int from_client;
    uint8_t buf[BUF_SIZE];
    size_t len;
    int fds[MAX_FDS * 2]; /* 收到了、还没随消息转发出去的 fd */
    int nfds;
};

static uint32_t registries[MAX_REGISTRIES];
static int registry_count;
static uint32_t globals[MAX_GLOBALS]; /* 放行过的 global 编号 */
static int global_count;

static int allowed_iface(const char *name)
{
    return !strcmp(name, "wl_seat") || !strcmp(name, "ext_data_control_manager_v1") ||
           !strcmp(name, "zwlr_data_control_manager_v1");
}

static uint32_t u32(const uint8_t *p)
{
    uint32_t v;
    memcpy(&v, p, 4);
    return v;
}

static int is_registry(uint32_t id)
{
    for (int i = 0; i < registry_count; i++)
        if (registries[i] == id)
            return 1;
    return 0;
}

static int global_index(uint32_t name)
{
    for (int i = 0; i < global_count; i++)
        if (globals[i] == name)
            return i;
    return -1;
}

/* QQ 发来的一条消息：1 转发，-1 违规，断开 */
static int check_request(const uint8_t *m, size_t size)
{
    uint32_t id = u32(m), op = u32(m + 4) & 0xffff;
    if (id == 1) { /* wl_display */
        if (op == 0 && size == 12) /* sync */
            return 1;
        if (op == 1 && size == 12 && registry_count < MAX_REGISTRIES) { /* get_registry */
            registries[registry_count++] = u32(m + 8);
            return 1;
        }
        return -1;
    }
    if (is_registry(id)) /* 只有 bind(name, …) */
        return op == 0 && size >= 12 && global_index(u32(m + 8)) >= 0 ? 1 : -1;
    return 1; /* 只能是从放行的接口派生出来的对象 */
}

/* 合成器发来的一条消息：1 转发，0 丢掉（registry 事件不带 fd，丢掉不影响 fd 对应关系） */
static int check_event(const uint8_t *m, size_t size)
{
    uint32_t op = u32(m + 4) & 0xffff;
    if (!is_registry(u32(m)))
        return 1;
    if (size < 12)
        return 0;
    uint32_t name = u32(m + 8);
    int idx = global_index(name);
    if (op == 1) { /* global_remove */
        if (idx < 0)
            return 0;
        globals[idx] = globals[--global_count];
        return 1;
    }
    if (op != 0 || size < 20) /* global(name, interface, version) */
        return 0;
    uint32_t slen = u32(m + 12);
    if (!slen || slen > size - 16 || m[16 + slen - 1] || !allowed_iface((const char *)m + 16))
        return 0;
    if (idx < 0) {
        if (global_count == MAX_GLOBALS)
            return 0;
        globals[global_count++] = name;
    }
    return 1;
}

static int send_all(struct stream *s, const uint8_t *data, size_t len)
{
    while (len) {
        struct iovec iov = { (void *)data, len };
        union { char b[CMSG_SPACE(sizeof(int) * MAX_FDS)]; struct cmsghdr align; } c;
        struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1 };
        /* 多于 28 个时分几次发：先用一条消息头的 4 字节带走一批 */
        int n = s->nfds < MAX_FDS ? s->nfds : MAX_FDS;
        if (n) {
            memset(&c, 0, sizeof c);
            msg.msg_control = c.b;
            msg.msg_controllen = CMSG_SPACE(sizeof(int) * n);
            struct cmsghdr *h = CMSG_FIRSTHDR(&msg);
            h->cmsg_level = SOL_SOCKET;
            h->cmsg_type = SCM_RIGHTS;
            h->cmsg_len = CMSG_LEN(sizeof(int) * n);
            memcpy(CMSG_DATA(h), s->fds, sizeof(int) * n);
            if (s->nfds > n)
                iov.iov_len = 4;
        }
        ssize_t w = sendmsg(s->to, &msg, MSG_NOSIGNAL);
        if (w < 0) {
            if (errno == EINTR)
                continue;
            return -1;
        }
        for (int i = 0; i < n; i++)
            close(s->fds[i]);
        s->nfds -= n;
        memmove(s->fds, s->fds + n, sizeof(int) * s->nfds);
        data += w;
        len -= (size_t)w;
    }
    return 0;
}

/* 读一次、转发其中完整的消息。返回 -1 表示这条连接该结束了。 */
static int pump(struct stream *s)
{
    static uint8_t out[BUF_SIZE];
    struct iovec iov = { s->buf + s->len, sizeof s->buf - s->len };
    union { char b[CMSG_SPACE(sizeof(int) * MAX_FDS)]; struct cmsghdr align; } c;
    struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = c.b, .msg_controllen = sizeof c.b };
    ssize_t r = recvmsg(s->from, &msg, MSG_CMSG_CLOEXEC);
    if (r < 0 && errno == EINTR)
        return 0;
    if (r <= 0 || (msg.msg_flags & MSG_CTRUNC))
        return -1;
    for (struct cmsghdr *h = CMSG_FIRSTHDR(&msg); h; h = CMSG_NXTHDR(&msg, h)) {
        if (h->cmsg_level != SOL_SOCKET || h->cmsg_type != SCM_RIGHTS)
            continue;
        int n = (int)((h->cmsg_len - CMSG_LEN(0)) / sizeof(int));
        if (s->nfds + n > (int)(sizeof s->fds / sizeof *s->fds))
            return -1;
        memcpy(s->fds + s->nfds, CMSG_DATA(h), sizeof(int) * n);
        s->nfds += n;
    }
    s->len += (size_t)r;

    size_t off = 0, olen = 0;
    while (s->len - off >= 8) {
        const uint8_t *m = s->buf + off;
        size_t size = u32(m + 4) >> 16;
        if (size < 8 || (size & 3))
            return -1;
        if (size > s->len - off)
            break;
        int ok = s->from_client ? check_request(m, size) : check_event(m, size);
        if (ok < 0) {
            LOG("refused a request outside the clipboard protocol, closing");
            return -1;
        }
        if (ok) {
            memcpy(out + olen, m, size);
            olen += size;
        }
        off += size;
    }
    memmove(s->buf, s->buf + off, s->len - off);
    s->len -= off;
    return send_all(s, out, olen);
}

static int connect_compositor(void)
{
    const char *disp = getenv("WAYLAND_DISPLAY"), *dir = getenv("XDG_RUNTIME_DIR");
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    int n;
    if (!disp || !*disp)
        disp = "wayland-0";
    if (*disp == '/')
        n = snprintf(a.sun_path, sizeof a.sun_path, "%s", disp);
    else
        n = dir ? snprintf(a.sun_path, sizeof a.sun_path, "%s/%s", dir, disp) : -1;
    if (n < 0 || n >= (int)sizeof a.sun_path)
        return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd >= 0 && connect(fd, (struct sockaddr *)&a, sizeof a) != 0) {
        LOG("cannot connect to %s: %s", a.sun_path, strerror(errno));
        close(fd);
        return -1;
    }
    return fd;
}

static void relay(int client)
{
    static struct stream up, down;
    int server = connect_compositor();
    if (server < 0)
        return;
    up.from = down.to = client;
    down.from = up.to = server;
    up.from_client = 1;
    struct pollfd p[2] = { { client, POLLIN, 0 }, { server, POLLIN, 0 } };
    for (;;) {
        if (poll(p, 2, -1) < 0) {
            if (errno == EINTR)
                continue;
            return;
        }
        if ((p[0].revents && pump(&up) < 0) || (p[1].revents && pump(&down) < 0))
            return;
    }
}

int main(int argc, char **argv)
{
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    if (argc != 3 || strlen(argv[1]) >= sizeof a.sun_path) {
        fprintf(stderr, "usage: qq-clip-proxy <socket> <pid>\n");
        return 2;
    }
    strcpy(a.sun_path, argv[1]);
    pid_t watch = (pid_t)atol(argv[2]);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_IGN); /* 子进程自动回收 */
    umask(077);
    unlink(a.sun_path);
    int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (s < 0 || bind(s, (struct sockaddr *)&a, sizeof a) != 0 || listen(s, 8) != 0) {
        LOG("cannot listen on %s: %s", a.sun_path, strerror(errno));
        return 1;
    }
    while (kill(watch, 0) == 0 || errno != ESRCH) {
        struct pollfd p = { s, POLLIN, 0 };
        if (poll(&p, 1, 1000) <= 0)
            continue;
        int c = accept4(s, NULL, NULL, SOCK_CLOEXEC);
        if (c < 0)
            continue;
        if (fork() == 0) {
            close(s);
            relay(c);
            _exit(0);
        }
        close(c);
    }
    unlink(a.sun_path);
    return 0;
}
