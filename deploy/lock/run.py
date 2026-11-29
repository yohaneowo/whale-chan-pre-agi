"""日记本上锁：dsh 这一端的转接器（DSH sandbox-local 的 runnerCommand）。

DSH 要用沙盒跑一个指令时，会执行：
    python3 -I -S run.py --socket <socket> [bwrap 格式的沙盒参数…] -- <指令…>
这里不自己跑指令，而是把指令、工作目录、环境变数和继承下来的 fd（stdin/stdout/stderr，workflow 还有控制管线）
交给 dsh-tools 帐号的执行代理（broker.py），等它跑完照样回传结束码；被转发的信号照转。
沙盒参数只看出模式：有「--tmpfs /tmp」与「--bind 目录 目录」就是 workspace-write（只能写那个目录与 /tmp），
没有就是 read-only。自己出问题时 stderr 印「dsh-tools-run:」开头的一行、结束码 125，DSH 会当成沙盒不能用（不会改用 dsh 自己跑）。
"""

import json
import os
import signal
import socket
import struct
import sys

try:  # 只在 Linux 用到
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

MAGIC = b"DSHT"
HEADER = struct.Struct(">4sI")
FORWARD = [getattr(signal, name) for name in ("SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM", "SIGUSR1", "SIGUSR2", "SIGWINCH") if hasattr(signal, name)]


class Usage(Exception):
    pass


def parse(args):
    """回传 (socket, mode, root, argv)。"""
    if len(args) < 2 or args[0] != "--socket":
        raise Usage("missing --socket")
    path = args[1]
    rest = args[2:]
    if "--" not in rest:
        raise Usage("missing --")
    split = rest.index("--")
    profile, argv = rest[:split], rest[split + 1:]
    if not argv:
        raise Usage("empty command")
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
    return path, mode, root if mode == "workspace-write" else None, argv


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


def request(mode, root, argv, fds):
    return {"op": "exec", "argv": argv, "cwd": os.getcwd(), "env": dict(os.environ), "mode": mode, "root": root, "fds": fds}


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


def run(sock, mode, root, argv):
    fds = inherited_fds()
    body = json.dumps(request(mode, root, argv, fds)).encode("utf-8")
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
        path, mode, root, argv = parse(args)
    except Usage as error:
        fail(f"usage: {error}")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(path)
    except OSError as error:
        fail(f"cannot reach the tools broker ({os.strerror(error.errno) if error.errno else error})")
    run(sock, mode, root, argv)


if __name__ == "__main__":
    main(sys.argv[1:])
