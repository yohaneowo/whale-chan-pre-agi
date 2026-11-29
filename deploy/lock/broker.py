"""日记本上锁：工具帐号这一端的执行代理。

每个可见范围一个帐号、一个 socket（群聊 dsh-tools、主人私讯 dsh-tools-owner）：systemd 的 dsh-tools-<名字>.socket
（Accept=yes）每来一个连线就用那个帐号开一个本程式，连线在 fd 0。只有 dsh 帐号连得进来（socket 0660 root:dsh）。
这个帐号的 /tmp 是 systemd 绑进来的 /var/lib/dsh-tools-tmp/<名字>（每个可见范围各一个）。两种请求：

- exec：dsh 那一端（run.py）把要跑的指令、工作目录、环境变数和它自己的 stdin/stdout/stderr（还有 workflow 用的
  控制管线）用 SCM_RIGHTS 交过来；这里用这个帐号的权限、在 DSH 原本的 Landlock 写入限制底下 exec 它，
  等它结束把结束码回传。连线断了（dsh 那一端被杀）就把整组程序杀掉。
  可写的目录只收这个帐号自己的工作区（--roots）；环境变数只收白名单；fd 只收管线、socket、终端机与只写的一般档。
- open：读写档工具要读写某个位置之前，先请这个帐号开一次，回传开到的是哪个档（装置号、inode、真实路径）；
  开不了就回错误码。dsh 只读写这个帐号开得了的档。

不记任何指令内容与档案内容；只用标准函式库。
"""

import errno
import json
import os
import posixpath
import re
import select
import signal
import socket
import stat
import struct
import sys

try:  # 只在 Linux 用到；在别的系统上也要能载入（跑纯函式的测试）
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

MAGIC = b"DSHT"
HEADER = struct.Struct(">4sI")
MAX_BODY = 8 * 1024 * 1024
MAX_FDS = 16
FORWARD_SIGNALS = {getattr(signal, name) for name in ("SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM", "SIGUSR1", "SIGUSR2", "SIGWINCH", "SIGKILL")
                   if hasattr(signal, name)}
MODES = {"read-only", "workspace-write"}
NEEDS = {"read", "dir", "create", "write", "lstat"}
# 环境变数只收白名单（run.py 那一端先挡一次，这里再挡一次）：不在名单上的一律不往下传
# （像 DSH_ACCESS_URL 这种名字看不出是机密的也挡得住）。HOME、USER、LOGNAME、TMPDIR 由这里设。
ENV_NAMES = {"PATH", "LANG", "LANGUAGE", "TERM", "COLORTERM", "TZ", "COLUMNS", "LINES", "NO_COLOR", "FORCE_COLOR",
             "CLICOLOR", "CLICOLOR_FORCE", "PAGER", "GIT_PAGER", "MANPAGER", "EDITOR", "VISUAL", "SHELL",
             "PYTHONIOENCODING", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE", "DEBIAN_FRONTEND",
             "GIT_TERMINAL_PROMPT", "PWD", "OLDPWD", "SHLVL"}
ENV_PATTERN = re.compile(r"LC_[A-Z]+")
# fd 只收 0～9（stdin/stdout/stderr 与 workflow 的控制管线）。
MAX_TARGET = 9
O_PATH = getattr(os, "O_PATH", 0o10000000)


class Refused(Exception):
    pass


def filter_env(env, home, user):
    out = {}
    for key, value in env.items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise Refused("env")
        if not key or "=" in key or "\0" in key or "\0" in value:
            raise Refused("env")
        if key in ENV_NAMES or ENV_PATTERN.fullmatch(key):
            out[key] = value
    out.update({"HOME": home, "USER": user, "LOGNAME": user, "TMPDIR": "/tmp"})
    return out


def fd_allowed(fd, target):
    """管线、socket、终端机（含 /dev/null）可以；一般档只有 stdout/stderr、而且只写不读的才可以；其他（资料夹……）不行。"""
    try:
        info = os.fstat(fd)
    except OSError:
        return False
    if target < 0 or target > MAX_TARGET:
        return False
    mode = info.st_mode
    if stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode) or stat.S_ISCHR(mode):
        return True
    if stat.S_ISREG(mode) and target in (1, 2) and fcntl is not None:
        return fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_WRONLY
    return False


def inside(path, root):
    return path == root or path.startswith(root.rstrip("/") + "/")


def landlock_grants(mode, root):
    """跟 DSH 自己的 Landlock 一样：全部可读；workspace-write 只能写 /dev/null、/tmp 和工作目录。"""
    grants = ["--ro", "/", "--rw", "/dev/null"]
    if mode == "workspace-write":
        grants += ["--rw", "/tmp", "--rw", root]
    return grants


def check_exec(req, roots):
    argv = req.get("argv")
    if not isinstance(argv, list) or not argv or not all(isinstance(a, str) and "\0" not in a for a in argv):
        raise Refused("argv")
    cwd = req.get("cwd")
    if not isinstance(cwd, str) or not cwd.startswith("/") or "\0" in cwd:
        raise Refused("cwd")
    mode = req.get("mode")
    if mode not in MODES:
        raise Refused("mode")
    root = req.get("root")
    if mode == "workspace-write":
        if not isinstance(root, str) or not root.startswith("/") or "\0" in root or posixpath.normpath(root) != root:
            raise Refused("root")
        # 第 1 轮审查 High 1：只能写这个帐号自己的工作区（例如群聊的执行代理不接受写私讯工作区的请求）。
        if not any(inside(root, allowed) for allowed in roots):
            raise Refused("root is not this account's workspace")
    targets = req.get("fds")
    if (not isinstance(targets, list) or len(targets) > MAX_FDS or len(set(targets)) != len(targets)
            or not all(isinstance(t, int) and not isinstance(t, bool) and 0 <= t <= MAX_TARGET for t in targets)):
        raise Refused("fds")
    env = req.get("env")
    if not isinstance(env, dict):
        raise Refused("env")
    return argv, cwd, mode, root, targets, env


def recv_exact(conn, size):
    data = b""
    while len(data) < size:
        chunk = conn.recv(size - len(data))
        if not chunk:
            raise Refused("short read")
        data += chunk
    return data


def read_request(conn):
    head, fds, _flags, _addr = socket.recv_fds(conn, HEADER.size, MAX_FDS)
    try:
        if len(head) < HEADER.size:
            head += recv_exact(conn, HEADER.size - len(head))
        magic, size = HEADER.unpack(head)
        if magic != MAGIC or size > MAX_BODY:
            raise Refused("header")
        body = json.loads(recv_exact(conn, size).decode("utf-8"))
        if not isinstance(body, dict):
            raise Refused("body")
        return body, fds
    except BaseException:
        for fd in fds:
            os.close(fd)
        raise


def send(conn, obj):
    conn.sendall((json.dumps(obj) + "\n").encode("utf-8"))


def describe(fd):
    info = os.fstat(fd)
    kind = "file" if stat.S_ISREG(info.st_mode) else "dir" if stat.S_ISDIR(info.st_mode) else "other"
    return {"ok": True, "dev": str(info.st_dev), "ino": str(info.st_ino), "real": os.readlink(f"/proc/self/fd/{fd}"), "kind": kind}


def can(fd, mode):
    return os.access(f"/proc/self/fd/{fd}", mode)


def probe(path, need):
    """用这个帐号的权限开 path；回传开到的档，或是错误码（EACCES、ENOENT……）。"""
    if not isinstance(path, str) or not path.startswith("/") or "\0" in path or need not in NEEDS:
        raise Refused("open")
    fd = None
    try:
        if need == "read":
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
        elif need in ("dir", "create"):
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
            if need == "create" and not can(fd, os.W_OK | os.X_OK):
                return {"ok": False, "code": "EACCES"}
        elif need == "lstat":
            fd = os.open(path, O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        else:  # write：档案要读得到也写得到，所在的资料夹也要写得进去（原子写入会在那里建暂存档再改名）。
            fd = os.open(path, O_PATH | os.O_CLOEXEC)
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return {"ok": False, "code": "EISDIR"}
            if not can(fd, os.R_OK | os.W_OK):
                return {"ok": False, "code": "EACCES"}
            parent = os.open(os.path.dirname(os.readlink(f"/proc/self/fd/{fd}")), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
            try:
                if not can(parent, os.W_OK | os.X_OK):
                    return {"ok": False, "code": "EACCES"}
            finally:
                os.close(parent)
        return describe(fd)
    except OSError as error:
        return {"ok": False, "code": errno.errorcode.get(error.errno, "EIO")}
    finally:
        if fd is not None:
            os.close(fd)


def spawn(argv, cwd, mode, root, targets, fds, env, launcher):
    pid = os.fork()
    if pid:
        return pid
    try:
        os.setsid()
        base = max([*targets, *fds, 2]) + 1
        moved = [fcntl.fcntl(fd, fcntl.F_DUPFD, base) for fd in fds]
        for target, fd in zip(targets, moved):
            os.dup2(fd, target)
        keep = set(targets)
        for name in os.listdir("/proc/self/fd"):
            fd = int(name)
            if fd not in keep:
                try:
                    os.close(fd)
                except OSError:
                    pass
        signal.pthread_sigmask(signal.SIG_SETMASK, [])
        for sig in FORWARD_SIGNALS - {signal.SIGKILL}:
            signal.signal(sig, signal.SIG_DFL)
        try:
            os.chdir(cwd)
        except OSError as error:
            os.write(2, f"cannot use working directory {cwd}: {os.strerror(error.errno)} (Permission denied for the tools account)\n".encode())
            os._exit(126)
        os.execve(launcher, [launcher, *landlock_grants(mode, root), "--", *argv], env)
    except BaseException as error:  # exec 失败：照 Landlock 启动器的惯例回 125
        try:
            os.write(2, f"dsh-tools-run: exec failed: {type(error).__name__}\n".encode())
        finally:
            os._exit(125)


def kill_group(pid, sig):
    try:
        os.killpg(pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def supervise(conn, pid):
    """等子程序结束；连线收到转发的信号就转给整组，连线断了就整组杀掉。回传要送回去的结果（或 None）。"""
    pidfd = os.pidfd_open(pid)
    buffer = b""
    try:
        while True:
            ready, _, _ = select.select([conn, pidfd], [], [])
            if pidfd in ready:
                _, status = os.waitpid(pid, 0)
                code = os.waitstatus_to_exitcode(status)
                kill_group(pid, signal.SIGKILL)
                return {"signal": -code} if code < 0 else {"exit": code}
            if conn in ready:
                chunk = conn.recv(4096)
                if not chunk:
                    kill_group(pid, signal.SIGKILL)
                    os.waitpid(pid, 0)
                    return None
                buffer += chunk
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    try:
                        sig = int(json.loads(line).get("signal"))
                    except (ValueError, TypeError, AttributeError):
                        continue
                    if sig in FORWARD_SIGNALS:
                        kill_group(pid, sig)
    finally:
        os.close(pidfd)


def check_fds(fds, targets):
    for fd, target in zip(fds, targets):
        if not fd_allowed(fd, target):
            raise Refused("fd type")


def serve(conn, launcher, home, user, roots):
    try:
        req, fds = read_request(conn)
    except (Refused, ValueError, OSError) as error:
        try:
            send(conn, {"error": f"bad request ({error})"})
        except OSError:
            pass
        return 2
    try:
        op = req.get("op")
        if op == "open":
            for fd in fds:
                os.close(fd)
            send(conn, probe(req.get("path"), req.get("need")))
            return 0
        if op != "exec":
            raise Refused("op")
        argv, cwd, mode, root, targets, env = check_exec(req, roots)
        if len(fds) != len(targets):
            raise Refused("fds")
        check_fds(fds, targets)
        pid = spawn(argv, cwd, mode, root, targets, fds, filter_env(env, home, user), launcher)
    except Refused as error:
        for fd in fds:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            send(conn, {"error": f"refused ({error})"})
        except OSError:
            pass
        return 2
    for fd in fds:
        os.close(fd)
    result = supervise(conn, pid)
    if result is not None:
        try:
            send(conn, result)
        except OSError:
            pass
    return 0


def main(argv):
    opts = {"--launcher": None, "--home": None, "--user": None, "--roots": None}
    it = iter(argv)
    for key in it:
        if key not in opts:
            print(f"dsh-tools broker: unknown option {key}", file=sys.stderr)
            return 2
        opts[key] = next(it, None)
    if not all(opts.values()):
        print("dsh-tools broker: --launcher, --home, --user, --roots are required", file=sys.stderr)
        return 2
    roots = [r for r in opts["--roots"].split(":") if r]
    if not roots or not all(r.startswith("/") and r != "/" and posixpath.normpath(r) == r for r in roots):
        print("dsh-tools broker: --roots must be absolute directories", file=sys.stderr)
        return 2
    # 连线在 fd 0；复制一份来用，把 stdin／stdout 换成 /dev/null，免得子程序意外拿到它。
    null = os.open(os.devnull, os.O_RDWR)
    dup = os.dup(0)
    os.dup2(null, 0)
    os.dup2(null, 1)
    os.close(null)
    conn = socket.socket(fileno=dup)
    try:
        return serve(conn, opts["--launcher"], opts["--home"], opts["--user"], roots)
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
