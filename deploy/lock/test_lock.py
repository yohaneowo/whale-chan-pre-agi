"""日记本上锁：执行代理、转接器、权限、单元范本与打包脚本的测试。

纯函式在哪里都跑；要 fork、SCM_RIGHTS、/proc 的（真的把指令交给执行代理跑一次）只在 Linux 跑。
真的帐号与 DSH 宿主在 VM 沙盒测（lock-sandbox.sh）。
"""

import json
import os
import socket
import struct
import sys
import tempfile
import threading
import unittest
from unittest import mock
from pathlib import Path

try:  # 只在 Linux 用到
    import pwd
except ImportError:  # pragma: no cover
    pwd = None

sys.path.insert(0, str(Path(__file__).resolve().parent))

import broker  # noqa: E402
import build_lock_release as build  # noqa: E402
import perms  # noqa: E402
import render_units  # noqa: E402
import run  # noqa: E402

LINUX = sys.platform.startswith("linux")
LAUNCHER = "/opt/dsh/app/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run"


class RunnerParse(unittest.TestCase):
    def test_workspace_write_from_bwrap_args(self):
        args = ["--socket", "/run/t.sock", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc",
                "--die-with-parent", "--tmpfs", "/tmp", "--bind", "/srv/dsh/discord", "/srv/dsh/discord", "--", "bash", "-c", "ls"]
        self.assertEqual(run.parse(args)[:4], ("/run/t.sock", "workspace-write", "/srv/dsh/discord", ["bash", "-c", "ls"]))

    def test_read_only_without_bind(self):
        args = ["--socket", "/run/t.sock", "--ro-bind", "/", "/", "--", "rg", "x"]
        self.assertEqual(run.parse(args)[:4], ("/run/t.sock", "read-only", None, ["rg", "x"]))

    def test_bare_runner_prefix_is_read_only(self):
        self.assertEqual(run.parse(["--socket", "/s", "--", "rg"])[1:3], ("read-only", None))

    def test_usage_errors(self):
        for args in ([], ["--socket"], ["--socket", "/s", "bash"], ["--socket", "/s", "--"]):
            with self.assertRaises(run.Usage):
                run.parse(args)


class BrokerChecks(unittest.TestCase):
    def test_secret_names_never_reach_the_tools_account(self):
        env = {"PATH": "/usr/bin", "LANG": "C.UTF-8", "DSH_DISCORD_TOKEN": "t", "OPENCODE_GO_API_KEY": "k",
               "DOPPLER_TOKEN": "d", "MY_SECRET": "s", "LD_PRELOAD": "x", "HOME": "/var/lib/dsh"}
        out = broker.filter_env(env, "/var/lib/dsh-tools", "dsh-tools")
        self.assertEqual(out, {"PATH": "/usr/bin", "LANG": "C.UTF-8", "HOME": "/var/lib/dsh-tools",
                               "USER": "dsh-tools", "LOGNAME": "dsh-tools", "TMPDIR": "/tmp"})

    def test_both_ends_use_the_same_whitelist(self):
        self.assertEqual(broker.ENV_NAMES, run.ENV_NAMES)
        self.assertEqual(broker.ENV_PATTERN.pattern, run.ENV_PATTERN.pattern)
        self.assertEqual(broker.MAX_TARGET, run.MAX_TARGET)

    def test_landlock_grants_match_dsh(self):
        self.assertEqual(broker.landlock_grants("read-only", None), ["--ro", "/", "--rw", "/dev/null"])
        self.assertEqual(broker.landlock_grants("workspace-write", "/ws"),
                         ["--ro", "/", "--rw", "/dev/null", "--rw", "/tmp", "--rw", "/ws"])

    def test_bad_requests_are_refused(self):
        good = {"argv": ["bash", "-c", "x"], "cwd": "/ws", "mode": "read-only", "root": None, "fds": [0, 1, 2], "env": {}}
        broker.check_exec(good, ["/ws"])
        for change in ({"argv": []}, {"argv": ["a\0b"]}, {"cwd": "rel"}, {"mode": "danger-full-access"},
                       {"mode": "workspace-write", "root": None}, {"fds": [0, 0]}, {"fds": [True]}, {"env": []}):
            with self.assertRaises(broker.Refused, msg=change):
                broker.check_exec({**good, **change}, ["/ws"])

    def test_probe_refuses_relative_paths_and_unknown_needs(self):
        for path, need in (("rel", "read"), ("/x", "exec"), (None, "read")):
            with self.assertRaises(broker.Refused):
                broker.probe(path, need)


@unittest.skipUnless(LINUX, "要 Linux（fork、SCM_RIGHTS、/proc）")
class BrokerEndToEnd(unittest.TestCase):
    """同一个帐号跑：只测转接与结束码、fd、信号；换帐号的部分在 VM 沙盒测。"""

    def setUp(self):
        if not os.path.exists(LAUNCHER):
            self.skipTest("没有 DSH 的 landlock-run")
        self.launcher = LAUNCHER

    def exchange(self, argv, mode="read-only", root=None, stdin=None):
        server, client = socket.socketpair()
        out_r, out_w = os.pipe()
        in_r, in_w = os.pipe()
        thread = threading.Thread(target=broker.serve, args=(server, self.launcher, "/tmp", "t", ["/tmp"]))
        thread.start()
        body = json.dumps({"op": "exec", "argv": argv, "cwd": "/", "env": {"PATH": "/usr/bin:/bin"},
                           "mode": mode, "root": root, "fds": [0, 1]}).encode()
        socket.send_fds(client, [broker.HEADER.pack(broker.MAGIC, len(body))], [in_r, out_w])
        client.sendall(body)
        os.close(in_r)
        os.close(out_w)
        os.write(in_w, stdin or b"")
        os.close(in_w)
        reply = client.makefile("rb").readline()
        thread.join(10)
        output = b""
        while chunk := os.read(out_r, 4096):
            output += chunk
        os.close(out_r)
        client.close()
        server.close()
        return json.loads(reply), output

    def test_exit_code_and_stdout(self):
        result, output = self.exchange(["bash", "-c", "echo hi; exit 7"])
        self.assertEqual(result, {"exit": 7})
        self.assertEqual(output, b"hi\n")

    def test_stdin_passes_through(self):
        result, output = self.exchange(["cat"], stdin=b"piped")
        self.assertEqual((result, output), ({"exit": 0}, b"piped"))

    def test_probe_reports_inode(self):
        with tempfile.NamedTemporaryFile() as fh:
            got = broker.probe(fh.name, "read")
            self.assertTrue(got["ok"])
            self.assertEqual(got["ino"], str(os.stat(fh.name).st_ino))
        self.assertEqual(broker.probe("/nonexistent/x", "read"), {"ok": False, "code": "ENOENT"})


class Acl(unittest.TestCase):
    def test_access_acl_keeps_owner_bits_and_adds_tools(self):
        entries = perms.decode(perms.access_acl(0o600, [(982, 6)]))
        self.assertEqual(entries, [(perms.USER_OBJ, 6, perms.UNDEFINED), (perms.USER, 6, 982),
                                   (perms.GROUP_OBJ, 0, perms.UNDEFINED), (perms.MASK, 6, perms.UNDEFINED),
                                   (perms.OTHER, 0, perms.UNDEFINED)])

    def test_default_acl_gives_both_accounts_rwx_and_nobody_else(self):
        entries = perms.decode(perms.default_acl([982, 999]))
        self.assertIn((perms.USER, 7, 982), entries)
        self.assertIn((perms.USER, 7, 999), entries)
        self.assertIn((perms.GROUP_OBJ, 0, perms.UNDEFINED), entries)
        self.assertIn((perms.OTHER, 0, perms.UNDEFINED), entries)

    def test_entries_are_sorted_like_the_kernel_wants(self):
        entries = perms.decode(perms.access_acl(0o700, [(999, 7), (982, 7)]))
        users = [e[2] for e in entries if e[0] == perms.USER]
        self.assertEqual(users, [982, 999])


class Units(unittest.TestCase):
    def test_dropin_adds_every_tools_group_and_the_tmp_base(self):
        text = render_units.render_dropin({"GROUPS": "dsh-tools dsh-tools-owner", "TMP_BASE": "/var/lib/dsh-tools-tmp"})
        self.assertIn("SupplementaryGroups=dsh-tools dsh-tools-owner", text)
        self.assertIn("ReadWritePaths=/var/lib/dsh-tools-tmp", text)

    def test_missing_value_stops(self):
        values = {**Round1Units.CLASS, "INSTANCE_MEMORY_MAX_MB": "184"}
        with self.assertRaises(SystemExit):
            render_units.render_class({**values, "PRIVATE_PATHS": ""})
        with self.assertRaises(SystemExit):
            render_units.render_class({**values, "CLASS": "../x"})
        with self.assertRaises(SystemExit):
            render_units.render_class({**values, "ROOTS": "relative"})


CORDIS = "- id: social-runtime\n  config:\n    groupTools: full\n- id: hmr\n  disabled: true\n"
PACKAGE = json.dumps({"name": "dsh-social-runtime", "exports": {".": "./index.mjs", "./compaction": "./compaction.mjs"}})
INDEX = ("import process from 'node:process';\n"
         "x();\n"
         "\t\t\tthis.ctx.logger?.info?.(\n"
         "\t\t\t\t`回忆守门员 #${source.messageId}：` +\n"
         "\t\t\t\t\t(verdict.error ? 'a' : 'b') +\n"
         "\t\t\t\t\t`，${Date.now() - started} ms`,\n"
         "\t\t\t);\n"
         "y();\n")


OLD_DISCORD = ("// head\nimport {\n\tappendFileSync,\n} from 'node:fs';\nimport { gifToolkit } from './gif-tools.mjs';\n"
               "// 附件不经过文字的机密遮蔽 OLD\nexport function attachmentReader() {}\n"
               "const id = { type: 'string' };\n"
               "export function discordTools(runtime, localize, redact = (text) => text) {\n\tOLD();\n"
               "\treturn DEFINITIONS.map((definition) => ({\n\t\tname: definition.name,\n\t}));\n}\n")
NEW_DISCORD = ("// head\nimport {\n\tappendFileSync,\n} from 'node:fs';\nimport { gifToolkit } from './gif-tools.mjs';\n"
               "// 附件不经过文字的机密遮蔽 NEW\nexport function attachmentReader() { NEW(); }\n"
               "const id = { type: 'string' };\n"
               "export function discordTools(runtime, localize, redact = (text) => text) {\n\tNEW();\n"
               "\tconst tools = DEFINITIONS.map((definition) => ({\n\t\tname: definition.name,\n\t}));\n"
               "\treturn tools.map(withExec);\n}\n")


def synthetic_hashes():
    """把审过的基准换成上面这份假的 discord-tools／gif-tools（真的 release 在 VM 沙盒用 stage 测）。"""
    regions = []
    for start, end, inclusive, _ in build.DISCORD_REGIONS:
        a, b = build.region(OLD_DISCORD, start, end, inclusive, "t")
        regions.append((start, end, inclusive, build.sha(OLD_DISCORD[a:b])))
    start, end, _ = build.DISCORD_HEAD
    a, b = build.region(OLD_DISCORD, start, end, True, "t")
    return (mock.patch.object(build, "DISCORD_REGIONS", regions),
            mock.patch.object(build, "DISCORD_HEAD", (start, end, build.sha(OLD_DISCORD[a:b]))),
            mock.patch.object(build, "REPLACED", {"gif-tools.mjs": build.sha(b"// old gif\n")}))


class Build(unittest.TestCase):
    def test_cordis_runner_has_no_socket_and_each_class_has_its_own(self):
        text = build.patch_cordis(CORDIS)
        self.assertTrue(text.startswith(CORDIS))
        tail = text[len(CORDIS):]
        self.assertIn("- id: sandbox\n  config:\n    runnerCommand:\n", tail)
        self.assertIn("    - '/opt/dsh/vendor/dsh-tools-lock-0.2.0/run.py'\n    runnerFailureSignatures:\n", tail)
        self.assertNotIn("--socket", tail)
        self.assertIn("- id: fs-sandbox\n  disabled: true\n", tail)
        self.assertIn("    name: dsh-social-runtime/tools-lock\n", tail)
        line = next(x for x in tail.splitlines() if x.startswith("      classes: "))
        classes = json.loads(line[len("      classes: "):])
        self.assertEqual([(c["name"], c["socket"], c["roots"], c["tmp"], c["group"]) for c in classes], [
            ("group", "/run/dsh-tools/group.sock", ["/srv/dsh/discord", "/srv/dsh/heartbeat"],
             "/var/lib/dsh-tools-tmp/group", "dsh-tools"),
            ("owner", "/run/dsh-tools/owner.sock", ["/srv/dsh/owner"], "/var/lib/dsh-tools-tmp/owner",
             "dsh-tools-owner")])
        line = next(x for x in tail.splitlines() if x.startswith("      remaps: "))
        self.assertEqual(json.loads(line[len("      remaps: "):]), [
            {"from": "/var/lib/dsh/.dsh/heartbeat-discord-go", "class": "group", "workspace": "/srv/dsh/heartbeat"}])

    def test_cordis_refuses_a_second_patch(self):
        with self.assertRaises(build.Mismatch):
            build.patch_cordis(build.patch_cordis(CORDIS))

    def test_package_exports_tools_lock(self):
        data = json.loads(build.patch_package(PACKAGE))
        self.assertEqual(data["exports"]["./tools-lock"], "./tools-lock.mjs")
        with self.assertRaises(build.Mismatch):
            build.patch_package(build.patch_package(PACKAGE))

    def test_gate_verdict_goes_to_stdout_without_text(self):
        out = build.patch_gate_log(INDEX)
        self.assertNotIn("logger?.info", out)
        self.assertIn("process.stdout.write(\n\t\t\t\t`回忆守门员 #${source.messageId}：` +", out)
        self.assertIn("`，${Date.now() - started} ms\\n`,", out)
        self.assertNotIn("source.text", out)
        with self.assertRaises(build.Mismatch):
            build.patch_gate_log(out)

    def test_discord_tools_only_swaps_the_reviewed_regions(self):
        patches = synthetic_hashes()
        with patches[0], patches[1], patches[2]:
            out = build.patch_discord_tools(OLD_DISCORD, NEW_DISCORD)
            self.assertEqual(out, NEW_DISCORD)
            # 现行 release 那一段被改过（跟审过的不一样）：停下。
            with self.assertRaises(build.Mismatch):
                build.patch_discord_tools(OLD_DISCORD.replace("OLD();", "OTHER();"), NEW_DISCORD)
            with self.assertRaises(build.Mismatch):
                build.patch_discord_tools(OLD_DISCORD.replace("attachmentReader() {}", "attachmentReader() { x }"),
                                          NEW_DISCORD)

    def test_stage_writes_nothing_when_an_anchor_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = Path(tmp) / "old"
            social = old / "web/node_modules/dsh-social-runtime"
            social.mkdir(parents=True)
            (old / "web/cordis.patch.yml").write_text(CORDIS, encoding="utf-8")
            (social / "package.json").write_text(PACKAGE, encoding="utf-8")
            (social / "index.mjs").write_text("no anchor here\n", encoding="utf-8")
            (social / "discord-tools.mjs").write_text(OLD_DISCORD, encoding="utf-8", newline="\n")
            (social / "gif-tools.mjs").write_bytes(b"// old gif\n")
            files = Path(tmp) / "files"
            files.mkdir()
            for name in build.PLUGIN_FILES:
                (files / name).write_text("// x\n", encoding="utf-8")
            (files / "discord-tools.mjs").write_text(NEW_DISCORD, encoding="utf-8", newline="\n")
            (files / "gif-tools.mjs").write_text("// new gif\n", encoding="utf-8")
            patches = synthetic_hashes()
            with patches[0], patches[1], patches[2]:
                with self.assertRaises(build.Mismatch):
                    build.stage(old, Path(tmp) / "new", files)
                self.assertFalse((Path(tmp) / "new").exists())
                (social / "index.mjs").write_text(INDEX, encoding="utf-8")
                (social / "gif-tools.mjs").write_bytes(b"// changed gif\n")
                with self.assertRaises(build.Mismatch):
                    build.stage(old, Path(tmp) / "new", files)
                self.assertFalse((Path(tmp) / "new").exists())
                (social / "gif-tools.mjs").write_bytes(b"// old gif\n")
                changed = build.stage(old, Path(tmp) / "new", files)
            self.assertEqual(len(changed), 7)
            self.assertEqual(sorted(f"web/node_modules/dsh-social-runtime/{Path(c).name}" if "social" in c else c
                                    for c in (x.replace("\\", "/") for x in changed)), build.CHANGED)
            new_social = Path(tmp) / "new/web/node_modules/dsh-social-runtime"
            self.assertIn("process.stdout.write", (new_social / "index.mjs").read_text(encoding="utf-8"))
            self.assertEqual((new_social / "discord-tools.mjs").read_text(encoding="utf-8"), NEW_DISCORD)
            self.assertEqual((new_social / "gif-tools.mjs").read_text(encoding="utf-8"), "// new gif\n")


# —— 第 1 轮审查 ——

class Round1Runner(unittest.TestCase):
    def test_workspace_override_for_heartbeat_sessions(self):
        """心跳会话：DSH 给的工作目录在 dsh 家目录，改用 tools-lock 接上的 --workspace。"""
        args = ["--socket", "/run/g.sock", "--workspace", "/srv/dsh/heartbeat", "--tmpfs", "/tmp",
                "--bind", "/var/lib/dsh/.dsh/heartbeat", "/var/lib/dsh/.dsh/heartbeat", "--", "ls"]
        got = run.parse(args)
        self.assertEqual(got[:4], ("/run/g.sock", "workspace-write", "/srv/dsh/heartbeat", ["ls"]))

    def test_no_workspace_is_refused(self):
        with self.assertRaises(run.Usage):
            run.parse(["--no-workspace", "--", "ls"])
        with self.assertRaises(run.Usage):
            run.parse(["--socket", "/a", "--socket", "/b", "--", "ls"])

    def test_only_whitelisted_env_names_are_sent(self):
        env = {"PATH": "/usr/bin", "LANG": "C.UTF-8", "LC_ALL": "C", "TERM": "xterm", "TZ": "Asia/Taipei",
               "DSH_ACCESS_URL": "http://127.0.0.1:3080/?t=x", "DSH_DISCORD_TOKEN": "t", "WEB_URL": "u",
               "PYTHONPATH": "/var/lib/dsh", "BASH_FUNC_x%%": "() { :; }", "GIT_ASKPASS": "/x", "HOME": "/var/lib/dsh"}
        self.assertEqual(run.allowed_env(env), {"PATH": "/usr/bin", "LANG": "C.UTF-8", "LC_ALL": "C",
                                                "TERM": "xterm", "TZ": "Asia/Taipei"})


class Round1Broker(unittest.TestCase):
    GOOD = {"argv": ["bash", "-c", "x"], "cwd": "/srv/dsh/discord", "mode": "workspace-write",
            "root": "/srv/dsh/discord", "fds": [0, 1, 2], "env": {}}

    def test_root_must_be_this_accounts_workspace(self):
        """High 1：群聊帐号的执行代理不接受「写私讯工作区」的请求（不靠 DSH 给对参数）。"""
        roots = ["/srv/dsh/discord", "/srv/dsh/heartbeat"]
        broker.check_exec(self.GOOD, roots)
        broker.check_exec({**self.GOOD, "root": "/srv/dsh/discord/room"}, roots)
        for root in ("/srv/dsh/owner", "/srv/dsh", "/srv/dsh/discord-evil", "/tmp", "/srv/dsh/discord/../owner"):
            with self.assertRaises(broker.Refused, msg=root):
                broker.check_exec({**self.GOOD, "root": root}, roots)

    def test_env_is_a_whitelist(self):
        env = {"PATH": "/usr/bin", "LANG": "C.UTF-8", "DSH_ACCESS_URL": "http://127.0.0.1:3080/?t=x",
               "WEB_URL": "u", "PYTHONPATH": "/x", "BASH_FUNC_x%%": "() { :; }", "NODE_OPTIONS": "--x"}
        self.assertEqual(broker.filter_env(env, "/h", "u"),
                         {"PATH": "/usr/bin", "LANG": "C.UTF-8", "HOME": "/h", "USER": "u", "LOGNAME": "u",
                          "TMPDIR": "/tmp"})

    def test_fd_targets_are_a_whitelist(self):
        for fds in ([0, 1, 2, 3], [0, 1, 2, 3, 4], [0, 1, 2, 9]):
            broker.check_exec({**self.GOOD, "fds": fds}, ["/srv/dsh/discord"])
        for fds in ([0, 1, 2, 10], [0, 1, 2, 255], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0]):
            with self.assertRaises(broker.Refused, msg=fds):
                broker.check_exec({**self.GOOD, "fds": fds}, ["/srv/dsh/discord"])


@unittest.skipUnless(LINUX, "要 Linux（fstat 各种 fd）")
class Round1FdTypes(unittest.TestCase):
    def test_only_pipes_sockets_and_terminals_are_passed(self):
        """dsh 那边的 fd 交过去以前先看种类：资料夹、唯读或可读的一般档一律不交（交过去就能经由它读 dsh 的档）。"""
        r, w = os.pipe()
        a, b = socket.socketpair()
        null = os.open(os.devnull, os.O_RDWR)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "f")
            Path(path).write_text("secret")
            ro = os.open(path, os.O_RDONLY)
            rw = os.open(path, os.O_RDWR)
            wo = os.open(path, os.O_WRONLY | os.O_APPEND)
            d = os.open(tmp, os.O_RDONLY | os.O_DIRECTORY)
            try:
                for fd in (r, w, a.fileno(), null):
                    self.assertTrue(broker.fd_allowed(fd, 0), fd)
                self.assertTrue(broker.fd_allowed(wo, 1))
                for fd, target in ((ro, 0), (rw, 1), (d, 3), (wo, 3)):
                    self.assertFalse(broker.fd_allowed(fd, target), (fd, target))
                    self.assertFalse(run.fd_allowed(fd, target), (fd, target))
            finally:
                for fd in (r, w, null, ro, rw, wo, d):
                    os.close(fd)
                a.close()
                b.close()


@unittest.skipUnless(LINUX, "要 Linux（ACL 的 xattr、O_NOFOLLOW、fwalk）")
class Round1Perms(unittest.TestCase):
    def test_restore_does_not_follow_symlinks(self):
        """High 4：回滚时工作区里的档或资料夹被换成捷径，不会改到捷径指过去（工作区外面）的档。"""
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            outside = os.path.join(tmp, "outside")
            os.makedirs(os.path.join(ws, "sub"))
            os.makedirs(outside)
            Path(ws, "a.txt").write_text("a")
            Path(ws, "sub", "inner.txt").write_text("i")
            Path(outside, "secret.md").write_text("s")
            Path(outside, "inner.txt").write_text("o")
            os.chmod(os.path.join(ws, "a.txt"), 0o644)
            os.chmod(os.path.join(ws, "sub", "inner.txt"), 0o644)
            backup = os.path.join(tmp, "b.json")
            perms.backup(backup, [ws])
            # 回滚前（她的 bash 能写工作区）：档换成捷径、资料夹换成捷径。
            os.remove(os.path.join(ws, "a.txt"))
            os.symlink(os.path.join(outside, "secret.md"), os.path.join(ws, "a.txt"))
            os.rename(os.path.join(ws, "sub"), os.path.join(ws, "sub-old"))
            os.symlink(outside, os.path.join(ws, "sub"))
            os.chmod(os.path.join(outside, "secret.md"), 0o600)
            os.chmod(os.path.join(outside, "inner.txt"), 0o600)
            perms.restore(backup, pwd.getpwuid(os.getuid()).pw_name, [ws])
            self.assertEqual(os.stat(os.path.join(outside, "secret.md")).st_mode & 0o777, 0o600)
            self.assertEqual(os.stat(os.path.join(outside, "inner.txt")).st_mode & 0o777, 0o600)
            self.assertTrue(os.path.islink(os.path.join(ws, "a.txt")))

    def test_restore_leaves_unbacked_paths_alone(self):
        """#86 第 9 条：备份里没有的路径，只改工具帐号自己建的、只有一个名字的；别的（dsh 自己后来建的、多个名字的）不碰。"""
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            outside = os.path.join(tmp, "outside")
            os.makedirs(ws)
            os.makedirs(outside)
            Path(ws, "old.txt").write_text("o")
            backup = os.path.join(tmp, "b.json")
            perms.backup(backup, [ws])
            mine = Path(ws, "later-by-host.txt")
            mine.write_text("h")
            os.chmod(mine, 0o644)
            elsewhere = Path(outside, "keep.txt")
            elsewhere.write_text("k")
            os.chmod(elsewhere, 0o644)
            os.link(elsewhere, os.path.join(ws, "second-name.txt"))
            me = os.getuid()
            tools = 60011
            made = None
            if os.geteuid() == 0:
                made = Path(ws, "made-by-tools.txt")
                made.write_text("t")
                os.chown(made, tools, tools)
                os.chmod(made, 0o664)
                os.chown(elsewhere, tools, tools)
            perms.restore(backup, pwd.getpwuid(me).pw_name, [ws], {tools})
            self.assertEqual(mine.stat().st_mode & 0o777, 0o644, "dsh 自己后来建的不碰")
            self.assertEqual(elsewhere.stat().st_mode & 0o777, 0o644, "多个名字的档（外面的档）不碰")
            if made is not None:
                self.assertEqual(made.stat().st_mode & 0o777, 0o600, "工具帐号建的改回 dsh 的")
                self.assertEqual(made.stat().st_uid, me)
                self.assertEqual(elsewhere.stat().st_uid, tools)

    def test_apply_keeps_each_workspace_to_its_own_account(self):
        """High 1：群聊工作区只给群聊帐号、私讯工作区只给私讯帐号；/srv/dsh 两个都只能进去看清单。"""
        with tempfile.TemporaryDirectory() as tmp:
            group = os.path.join(tmp, "discord")
            owner = os.path.join(tmp, "owner")
            for d in (group, owner):
                os.makedirs(os.path.join(d, "x"))
                Path(d, "x", "f.png").write_text("p")
                os.chmod(d, 0o755)
            host = os.getuid()
            perms.apply_classes([(60001, [group]), (60002, [owner])], host, [tmp])

            def users(path, key=perms.ACCESS):
                blob = os.getxattr(path, key)
                return {ident: perm for tag, perm, ident in perms.decode(blob) if tag == perms.USER}

            for path in (group, os.path.join(group, "x"), os.path.join(group, "x", "f.png")):
                self.assertIn(60001, users(path))
                self.assertNotIn(60002, users(path))
            self.assertEqual(set(users(group, perms.DEFAULT)), {60001, host})
            for path in (owner, os.path.join(owner, "x", "f.png")):
                self.assertIn(60002, users(path))
                self.assertNotIn(60001, users(path))
            self.assertEqual(users(tmp), {60001: 5, 60002: 5})
            # 工作区本身「其他人」一律没有权限（另一个帐号进不来）。
            self.assertEqual(os.stat(group).st_mode & 0o007, 0)
            self.assertEqual(os.stat(owner).st_mode & 0o007, 0)


class Round1Units(unittest.TestCase):
    CLASS = {"NAME": "dsh-tools", "CLASS": "group", "SOCKET": "/run/dsh-tools/group.sock", "HOST_GROUP": "dsh",
             "TOOLS_USER": "dsh-tools", "LOCK_DIR": "/opt/dsh/vendor/dsh-tools-lock-0.2.0", "LAUNCHER": LAUNCHER,
             "TOOLS_HOME": "/var/lib/dsh-tools", "ROOTS": "/srv/dsh/discord /srv/dsh/heartbeat",
             "TMP": "/var/lib/dsh-tools-tmp/group",
             "PRIVATE_PATHS": "-/var/lib/dsh -/srv/dsh/owner -/var/lib/dsh-tools-tmp/owner"}

    def test_budget_fits_a_2gib_machine(self):
        """整台 2 GiB（dsh 上限 1.4 GiB）：工具的记忆体上限要塞得进剩下的，不用 swap，CPU 只给一半。"""
        b = render_units.budget(2048, 2)
        self.assertLessEqual(b["MEMORY_MAX_MB"], 2048 - 1400 - 256)
        self.assertGreaterEqual(b["MEMORY_MAX_MB"], 128)
        self.assertLess(b["INSTANCE_MEMORY_MAX_MB"], b["MEMORY_MAX_MB"])
        self.assertEqual(b["CPU_QUOTA"], "100%")
        self.assertLessEqual(render_units.budget(5421, 4)["MEMORY_MAX_MB"], 768)
        slice_text = render_units.render_slice({"NAME": "dsh-tools", **{k: str(v) for k, v in b.items()}})
        self.assertIn(f"MemoryMax={b['MEMORY_MAX_MB']}M", slice_text)
        self.assertIn("MemorySwapMax=0", slice_text)
        self.assertIn("CPUWeight=20", slice_text)

    def test_each_class_has_its_own_account_socket_and_tmp(self):
        out = render_units.render_class({**self.CLASS, "INSTANCE_MEMORY_MAX_MB": "184"})
        self.assertEqual(sorted(out), ["dsh-tools-group.socket", "dsh-tools-group@.service"])
        service = out["dsh-tools-group@.service"]
        self.assertIn("User=dsh-tools", service)
        self.assertIn("BindPaths=/var/lib/dsh-tools-tmp/group:/tmp", service)
        self.assertNotIn("JoinsNamespaceOf", service)
        self.assertIn("--roots /srv/dsh/discord:/srv/dsh/heartbeat", service)
        self.assertIn("InaccessiblePaths=-/var/lib/dsh -/srv/dsh/owner -/var/lib/dsh-tools-tmp/owner", service)
        self.assertIn("MemoryMax=184M", service)
        self.assertIn("OOMScoreAdjust=800", service)
        self.assertIn("OOMPolicy=continue", service)
        self.assertIn("Slice=dsh-tools.slice", service)
        self.assertIn("ListenStream=/run/dsh-tools/group.sock", out["dsh-tools-group.socket"])
        for text in out.values():
            self.assertNotRegex(text, r"@[A-Z_]+@")


STUB = r"""#!/bin/bash
# 假指令：记下被叫的样子；FAIL_ON 对得上就失败。
name=$(basename "$0")
echo "$name $*" >> "$FAKE/log"
if [ -n "${FAIL_ON:-}" ] && echo "$name $*" | grep -q -E -- "$FAIL_ON"; then echo "stub $name fails" >&2; exit 9; fi
case "$name" in
  useradd) for a in "$@"; do last=$a; done; mkdir -p "$FAKE/users"; touch "$FAKE/users/$last";
           home=$(echo "$*" | sed -E 's/.*--home-dir ([^ ]+).*/\1/'); mkdir -p "$home" ;;
  id) [ -e "$FAKE/users/$1" ] || exit 1; echo "uid=1($1)" ;;
  perms) if [ "$1" = backup ]; then echo '{}' > "$2"; fi ;;
  build) mkdir -p "$ROOT/releases/$2" ;;
  freeze) ln -sfn "releases/$3" "$2/current" ;;
  systemctl) if [ "$1" = is-active ]; then
               case "$*" in *dsh.service*)
                 # DSH_FLAP_ON_ACTIVE=N：第 N 次单独问 dsh.service 是不是在跑之前，dsh 刚好又重启了一次
                 # （新的那次也是 active，但还没就绪；之前读到的启动识别已经过时）。
                 actives=$(( $(cat "$FAKE/actives" 2>/dev/null || echo 0) + 1 )); echo $actives > "$FAKE/actives"
                 if [ -n "${DSH_FLAP_ON_ACTIVE:-}" ] && [ "$actives" = "$DSH_FLAP_ON_ACTIVE" ]; then
                   echo $(( $(cat "$FAKE/inv" 2>/dev/null || echo 0) + 1 )) > "$FAKE/inv"; touch "$FAKE/flapped"
                 fi
                 [ "${DSH_ACTIVE:-1}" = 1 ] || exit 3 ;; esac
             fi
             # 每次重启 dsh.service 换一个启动识别（InvocationID）。
             if [ "$*" = "restart dsh.service" ]; then echo $(( $(cat "$FAKE/inv" 2>/dev/null || echo 0) + 1 )) > "$FAKE/inv"; fi
             # DSH_FLAP_AT=N：第 N 次读启动识别之前 dsh 刚好又重启了一次（上一次读到的已经过时）。
             case "$*" in "show -p InvocationID --value dsh.service"|"show -p InvocationID -p ActiveState dsh.service")
               reads=$(( $(cat "$FAKE/reads" 2>/dev/null || echo 0) + 1 )); echo $reads > "$FAKE/reads"
               if [ -n "${DSH_FLAP_AT:-}" ] && [ "$reads" = "$DSH_FLAP_AT" ]; then
                 echo $(( $(cat "$FAKE/inv" 2>/dev/null || echo 0) + 1 )) > "$FAKE/inv"; touch "$FAKE/flapped"
               fi ;; esac
             if [ "$*" = "show -p InvocationID --value dsh.service" ]; then
               echo "inv$(cat "$FAKE/inv" 2>/dev/null || echo 0)"
             fi
             # 同一次查询一起回启动识别与状态（systemctl show 的顺序不一定照 -p 的顺序）。
             if [ "$*" = "show -p InvocationID -p ActiveState dsh.service" ]; then
               [ "${DSH_ACTIVE:-1}" = 1 ] && echo "ActiveState=active" || echo "ActiveState=failed"
               echo "InvocationID=inv$(cat "$FAKE/inv" 2>/dev/null || echo 0)"
             fi ;;
  journalctl) case "${DSH_LOCKED:-1}" in
                # 读到启动识别以后又重启：旧的那次印过「上锁就绪」，新的这次还没印（还在起来）。
                flap) want="inv$(cat "$FAKE/inv" 2>/dev/null || echo 0)"
                      if [ ! -e "$FAKE/flapped" ] || ! echo "$*" | grep -q -- "_SYSTEMD_INVOCATION_ID=$want"; then
                        echo "[tools-lock] 上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有"
                      fi ;;
                # 同一秒内上一次启动印的「上锁就绪」：照时间（--since）查得到，照这次的启动识别查不到。
                stale) case "$*" in
                         *_SYSTEMD_INVOCATION_ID=*) echo "[tools-lock] 已上锁：工作区 group、owner，子程序改道 有，模式夹住 有" ;;
                         *) echo "[tools-lock] 上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有" ;;
                       esac ;;
                1) echo "[tools-lock] 已上锁：工作区 group、owner，子程序改道 有，模式夹住 有"
                   echo "[tools-lock] 上锁就绪：子程序改道 有，模式夹住 有，提权拦截 有" ;;
                partial) echo "[tools-lock] 已上锁：工作区 group、owner，子程序改道 没有，模式夹住 有"
                         echo "[tools-lock] 上锁不完整：子程序改道 没有，模式夹住 有，提权拦截 有（不能切换）" ;;
                noguard) echo "[tools-lock] 已上锁：工作区 group、owner，子程序改道 有，模式夹住 有" ;;
              esac ;;
  runuser) case "$*" in
             *group.sock*) printf 'whoami=dsh-tools\nmemory: denied\n.env: denied\nowner workspace: denied\nprobe\n'
                           [ -n "${SMOKE_LEAK:-}" ] && echo "MEMORY READABLE" ;;
             *owner.sock*) printf 'whoami=dsh-tools-owner\nmemory: denied\ngroup workspace: denied\n' ;;
           esac ;;
esac
exit 0
"""


@unittest.skipUnless(LINUX, "要 Linux（跑 deploy.sh）")
class Round1Deploy(unittest.TestCase):
    """prepare／switch 中途失败要自动复原，不会停在只做一半的状态。外部指令全部换成假的（记下被叫的样子）。"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        t = Path(self.tmp)
        self.fake = t / "fake"
        self.bin = t / "bin"
        self.bin.mkdir()
        self.fake.mkdir()
        for name in ("systemctl", "useradd", "userdel", "groupdel", "runuser", "chown", "id", "perms", "build",
                     "freeze", "journalctl"):
            (self.bin / name).write_text(STUB, encoding="utf-8")
            os.chmod(self.bin / name, 0o755)
        self.root = t / "root"
        (self.root / "releases" / "old").mkdir(parents=True)
        os.symlink("releases/old", self.root / "current")
        for d in ("srv/discord", "srv/owner", "units/dsh.service.d", "state", "home"):
            (t / d).mkdir(parents=True)
        (t / "units/dsh.service.d/keep.conf").write_text("[Service]\n", encoding="utf-8")
        self.env = {**os.environ, "FAKE": str(self.fake), "ROOT": str(self.root), "OLD": "old", "NEW": "new",
                    "LOCK_DIR": str(t / "lock"), "STATE": str(t / "state"), "UNIT_DIR": str(t / "units"),
                    "SRV": str(t / "srv"), "TMP_BASE": str(t / "tmpbase"), "HOME_BASE": str(t / "home"),
                    "RUN_DIR": str(t / "run"), "GUARD_LOG": str(t / "guard.log"), "HOST_USER": "root",
                    "HOST_HOME": str(t / "hosthome"), "SYSTEMCTL": str(self.bin / "systemctl"),
                    "USERADD": str(self.bin / "useradd"), "USERDEL": str(self.bin / "userdel"),
                    "GROUPDEL": str(self.bin / "groupdel"), "RUNUSER": str(self.bin / "runuser"),
                    "CHOWN": str(self.bin / "chown"), "ID": str(self.bin / "id"), "PERMS": str(self.bin / "perms"),
                    "BUILD": str(self.bin / "build"), "FREEZE": str(self.bin / "freeze"),
                    "JOURNALCTL": str(self.bin / "journalctl"), "WAIT_SECS": "3", "PY": sys.executable}

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def deploy(self, step, **extra):
        import subprocess
        return subprocess.run(["bash", str(Path(__file__).resolve().parent / "deploy.sh"), step],
                              env={**self.env, **extra}, capture_output=True, text=True, timeout=120)

    def log(self):
        path = self.fake / "log"
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def assert_nothing_left(self):
        t = Path(self.tmp)
        self.assertEqual(sorted(p.name for p in (t / "units").iterdir()), ["dsh.service.d"])
        self.assertEqual(sorted(p.name for p in (t / "units/dsh.service.d").iterdir()), ["keep.conf"])
        self.assertFalse((t / "lock").exists())
        self.assertFalse((t / "tmpbase").exists())
        self.assertFalse((t / "srv/heartbeat").exists())
        self.assertFalse((self.root / "releases/new").exists())
        self.assertEqual(os.readlink(self.root / "current"), "releases/old")
        log = self.log()
        self.assertIn("userdel dsh-tools", log)
        self.assertIn("userdel dsh-tools-owner", log)

    def test_prepare_failure_at_each_step_rolls_back(self):
        for fail_on, extra in (("^systemctl enable --now dsh-tools-owner.socket", "systemctl disable --now dsh-tools-group.socket"),
                               ("^build release", "systemctl disable --now dsh-tools-owner.socket"),
                               ("^perms apply", "perms restore"),
                               ("", "perms restore")):
            with self.subTest(fail_on=fail_on or "smoke"):
                (self.fake / "log").unlink(missing_ok=True)
                for f in (self.fake / "users").glob("*") if (self.fake / "users").exists() else []:
                    f.unlink()
                out = self.deploy("prepare", FAIL_ON=fail_on, **({} if fail_on else {"SMOKE_LEAK": "1"}))
                self.assertNotEqual(out.returncode, 0, out.stdout)
                self.assertIn("倒着复原", out.stdout)
                self.assert_nothing_left()
                self.assertIn(extra, self.log())

    def test_prepare_success_keeps_everything(self):
        out = self.deploy("prepare")
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)
        t = Path(self.tmp)
        names = sorted(p.name for p in (t / "units").iterdir())
        self.assertEqual(names, ["dsh-tools-group.socket", "dsh-tools-group@.service", "dsh-tools-owner.socket",
                                 "dsh-tools-owner@.service", "dsh-tools.slice", "dsh.service.d"])
        self.assertTrue((t / "units/dsh.service.d/tools-lock.conf").exists())
        self.assertTrue((self.root / "releases/new").exists())
        self.assertNotIn("userdel", self.log())

    def test_switch_failure_switches_back(self):
        (self.root / "releases/new").mkdir()
        out = self.deploy("switch", DSH_LOCKED="0")
        self.assertNotEqual(out.returncode, 0, out.stdout)
        self.assertEqual(os.readlink(self.root / "current"), "releases/old")
        self.assertEqual(self.log().count("systemctl restart dsh.service"), 2)
        out = self.deploy("switch")
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)
        self.assertEqual(os.readlink(self.root / "current"), "releases/new")

    def test_switch_needs_every_interceptor(self):
        # #86 第 11 条：日志有「已上锁」，但子程序改道没接上、或提权拦截一直没接上：不能切换，要切回旧的。
        for state in ("partial", "noguard"):
            with self.subTest(state=state):
                os.unlink(self.root / "current")
                os.symlink("releases/old", self.root / "current")
                (self.root / "releases/new").mkdir(exist_ok=True)
                out = self.deploy("switch", DSH_LOCKED=state)
                self.assertNotEqual(out.returncode, 0, out.stdout)
                self.assertEqual(os.readlink(self.root / "current"), "releases/old")
                self.assertIn("上锁就绪", out.stdout)

    def test_switch_only_trusts_this_start(self):
        # 第 1 轮审查：同一秒内上一次启动印的「上锁就绪」不能算这一次的（要绑这次启动的识别）。
        (self.root / "releases/new").mkdir()
        out = self.deploy("switch", DSH_LOCKED="stale")
        self.assertNotEqual(out.returncode, 0, out.stdout)
        self.assertEqual(os.readlink(self.root / "current"), "releases/old")
        self.assertIn("_SYSTEMD_INVOCATION_ID=inv1", self.log())

    def test_switch_rechecks_the_start_after_ready(self):
        # 第 2 轮审查：读到这次的启动识别、它也印了「上锁就绪」，可是紧接着 dsh 又重启了（新的那次还没就绪）：
        # 不能拿上一次的就绪替新的这次放行，要切回旧的。第 1 次读是重启前，第 2 次是重启后，第 3 次之前又重启。
        (self.root / "releases/new").mkdir()
        out = self.deploy("switch", DSH_LOCKED="flap", DSH_FLAP_AT="3")
        self.assertNotEqual(out.returncode, 0, out.stdout + out.stderr)
        self.assertEqual(os.readlink(self.root / "current"), "releases/old")

    def test_check_rechecks_the_start_after_ready(self):
        # 第 2 轮审查：check 读到启动识别以后 dsh 又重启了：不能算就绪。
        out = self.deploy("check", DSH_LOCKED="flap", DSH_FLAP_AT="2", GUARD_LOG=os.devnull)
        self.assertNotEqual(out.returncode, 0, out.stdout + out.stderr)

    def test_switch_reads_start_and_active_together(self):
        # 第 3 轮审查：启动识别与 active 分两次读，中间刚好重启（新的那次 active、还没就绪），会拿上一次的就绪放行。
        # 要在同一次查询里一起核对：放行的话，放行以前不能发生过重启。
        (self.root / "releases/new").mkdir()
        out = self.deploy("switch", DSH_LOCKED="flap", DSH_FLAP_ON_ACTIVE="2")
        flapped = (self.fake / "flapped").exists()
        self.assertFalse(out.returncode == 0 and flapped, "重启以后新的那次还没就绪，却放行了：" + out.stdout)
        self.assertIn("show -p InvocationID -p ActiveState dsh.service", self.log())

    def test_check_reads_start_and_active_together(self):
        out = self.deploy("check", DSH_LOCKED="flap", DSH_FLAP_ON_ACTIVE="2", GUARD_LOG=os.devnull)
        flapped = (self.fake / "flapped").exists()
        self.assertFalse(out.returncode == 0 and flapped, "检查途中重启了，却算就绪：" + out.stdout)
        self.assertIn("show -p InvocationID -p ActiveState dsh.service", self.log())

    def test_check_only_trusts_this_start(self):
        out = self.deploy("check", DSH_LOCKED="stale", GUARD_LOG=os.devnull)
        self.assertNotEqual(out.returncode, 0, out.stdout)

    def test_check_needs_every_interceptor(self):
        out = self.deploy("check", DSH_LOCKED="partial", GUARD_LOG=os.devnull)
        self.assertNotEqual(out.returncode, 0, out.stdout)
        out = self.deploy("check", GUARD_LOG=os.devnull)
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)


if __name__ == "__main__":
    unittest.main()
