"""日记本上锁：dsh 这一端的转接器（DSH sandbox-local 的 runnerCommand）。

DSH 要用沙盒跑一个指令时，会执行 runnerCommand 加上沙盒参数；tools-lock（dsh 程序里的外挂）在她叫的工具执行期间，
照会话的可见范围在最前面接上要找哪一个帐号的执行代理：
    python3 -I -S run.py --socket <那个帐号的 socket> [--workspace <借用的工作区>] [bwrap 格式的沙盒参数…] -- <指令…>
这里不自己跑指令，而是把指令、工作目录、环境变数和继承下来的 fd（stdin/stdout/stderr，workflow 还有控制管线）
交给那个帐号的执行代理（broker.py），等它跑完照样回传结束码；被转发的信号照转。
- 没有 --socket（不在她叫的工具里、或 tools-lock 没接上）、或是 --no-workspace（会话没有工作区）：一律拒绝（失败就拒绝）。
- 沙盒参数只看出模式：有「--tmpfs /tmp」与「--bind 目录 目录」就是 workspace-write（只能写那个目录与 /tmp），
  没有就是 read-only。有 --workspace 时（心跳会话：DSH 给的目录在 dsh 家目录，执行代理的帐号进不去），可写的目录换成它，
  现在的目录不在它里面也换成它。
- 环境变数只交白名单里的名字；fd 只交管线、socket、终端机与只写的一般档（stdout/stderr 导到档案），
  资料夹与读得到的一般档不交（交过去那个帐号就能经由它读 dsh 的档）。
自己出问题时 stderr 印「dsh-tools-run:」开头的一行、结束码 125，DSH 会当成沙盒不能用（不会改用 dsh 自己跑）。
"""

import json
import os
import posixpath
import re
import signal
import socket
import stat
import struct
import sys

try:  # 只在 Linux 用到
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

MAGIC = b"DSHT"
HEADER = struct.Struct(">4sI")
FORWARD = [getattr(signal, name) for name in ("SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM", "SIGUSR1", "SIGUSR2", "SIGWINCH") if hasattr(signal, name)]
# 跟 broker.py 的白名单一样（两边各挡一次；这两个档要能单独跑，所以各写一份，测试核对两边一样）。
ENV_NAMES = {"PATH", "LANG", "LANGUAGE", "TERM", "COLORTERM", "TZ", "COLUMNS", "LINES", "NO_COLOR", "FORCE_COLOR",
             "CLICOLOR", "CLICOLOR_FORCE", "PAGER", "GIT_PAGER", "MANPAGER", "EDITOR", "VISUAL", "SHELL",
             "PYTHONIOENCODING", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE", "DEBIAN_FRONTEND",
             "GIT_TERMINAL_PROMPT", "PWD", "OLDPWD", "SHLVL"}
ENV_PATTERN = re.compile(r"LC_[A-Z]+")
MAX_TARGET = 9


class Usage(Exception):
    pass


def allowed_env(env):
    return {k: v for k, v in env.items() if isinstance(k, str) and isinstance(v, str)
            and (k in ENV_NAMES or ENV_PATTERN.fullmatch(k)) and "\0" not in v}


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


def parse(args):
    """回传 (socket, mode, root, argv, workspace)。"""
    path = workspace = None
    rest = list(args)
    while rest and rest[0] in ("--socket", "--workspace", "--no-workspace"):
        flag = rest.pop(0)
        if flag == "--no-workspace":
            raise Usage("this chat has no tools workspace")
        if not rest:
            raise Usage(f"missing value for {flag}")
        value = rest.pop(0)
        if not value.startswith("/") or "\0" in value:
            raise Usage(f"{flag} must be an absolute path")
        if flag == "--socket":
            if path is not None:
                raise Usage("--socket given twice")
            path = value
        else:
            if workspace is not None:
                raise Usage("--workspace given twice")
            workspace = posixpath.normpath(value)
    if path is None:
        raise Usage("missing --socket (not started by one of her tools)")
    if "--" not in rest:
        raise Usage("missing --")
    split = rest.index("--")
    profile, argv = rest[:split], rest[split + 1:]
    if not argv:
        raise Usage("empty command")
    if any(flag in ("--socket", "--workspace", "--no-workspace") for flag in profile):
        raise Usage("lock options must come first")
    root = None
    tmp = False
    i = 0
    while i < len(profile):
        flag = profile[i]
        if flag == "--bind" and i + 2 < len(profile) and profile[i + 1] == profile[i + 2]:
            root = profile[i + 1]
            i += 3
            continue
        if flag == "--tmpfs" and i + 1 < len(profile) and profile[i + 1] == "/tmp":
            tmp = True
        i += 1
    mode = "workspace-write" if root and tmp else "read-only"
    if mode == "workspace-write" and workspace is not None:
        root = workspace
    return path, mode, root if mode == "workspace-write" else None, argv, workspace


def inherited_fds():
    """继承下来的 fd（没有 close-on-exec 的）；Python 自己开的都有 close-on-exec。"""
    fds = []
    for name in os.listdir("/proc/self/fd"):
        fd = int(name)
        try:
            flags = fcntl.fcntl(fd, fcntl.F_GETFD)
        except OSError:
            continue
        if not flags & fcntl.FD_CLOEXEC:
            fds.append(fd)
    return sorted(fds)


def passable_fds():
    """只交白名单里的 fd；不交的那些，指令那边就当没有。"""
    return [fd for fd in inherited_fds() if fd_allowed(fd, fd)]


def working_directory(workspace):
    cwd = os.getcwd()
    if workspace is not None and not inside(cwd, workspace):
        return workspace
    return cwd


def request(mode, root, argv, fds, workspace=None):
    return {"op": "exec", "argv": argv, "cwd": working_directory(workspace), "env": allowed_env(dict(os.environ)),
            "mode": mode, "root": root, "fds": fds}


def fail(reason):
    sys.stderr.write(f"dsh-tools-run: {reason}\n")
    sys.stderr.flush()
    os._exit(125)


def finish(result):
    if "exit" in result:
        os._exit(int(result["exit"]) & 0xFF)
    if "signal" in result:
        sig = int(result["signal"])
        try:
            signal.signal(sig, signal.SIG_DFL)
            os.kill(os.getpid(), sig)
        except (OSError, ValueError):
            pass
        os._exit(128 + sig)
    fail(f"broker refused: {result.get('error', 'unknown')}")


def run(sock, mode, root, argv, workspace=None):
    fds = passable_fds()
    body = json.dumps(request(mode, root, argv, fds, workspace)).encode("utf-8")
    socket.send_fds(sock, [HEADER.pack(MAGIC, len(body))], fds)
    sock.sendall(body)

    def forward(sig, _frame):
        try:
            sock.sendall((json.dumps({"signal": int(sig)}) + "\n").encode())
        except OSError:
            pass

    for sig in FORWARD:
        signal.signal(sig, forward)
    # 我们自己不碰 stdin/stdout：都交给那边的指令了。
    buffer = b""
    while True:
        try:
            chunk = sock.recv(4096)
        except InterruptedError:
            continue
        except OSError as error:
            fail(f"broker connection failed ({os.strerror(error.errno) if error.errno else error})")
        if not chunk:
            fail("broker closed the connection")
        buffer += chunk
        if b"\n" in buffer:
            line = buffer.split(b"\n", 1)[0]
            try:
                result = json.loads(line)
            except ValueError:
                fail("bad broker reply")
            finish(result)


def main(args):
    try:
        path, mode, root, argv, workspace = parse(args)
    except Usage as error:
        fail(f"usage: {error}")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(path)
    except OSError as error:
        fail(f"cannot reach the tools broker ({os.strerror(error.errno) if error.errno else error})")
    run(sock, mode, root, argv, workspace)


if __name__ == "__main__":
    main(sys.argv[1:])
