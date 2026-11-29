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
from pathlib import Path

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
        self.assertEqual(run.parse(args), ("/run/t.sock", "workspace-write", "/srv/dsh/discord", ["bash", "-c", "ls"]))

    def test_read_only_without_bind(self):
        args = ["--socket", "/run/t.sock", "--ro-bind", "/", "/", "--", "rg", "x"]
        self.assertEqual(run.parse(args), ("/run/t.sock", "read-only", None, ["rg", "x"]))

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
                               "USER": "dsh-tools", "LOGNAME": "dsh-tools"})

    def test_landlock_grants_match_dsh(self):
        self.assertEqual(broker.landlock_grants("read-only", None), ["--ro", "/", "--rw", "/dev/null"])
        self.assertEqual(broker.landlock_grants("workspace-write", "/ws"),
                         ["--ro", "/", "--rw", "/dev/null", "--rw", "/tmp", "--rw", "/ws"])

    def test_bad_requests_are_refused(self):
        good = {"argv": ["bash", "-c", "x"], "cwd": "/ws", "mode": "read-only", "root": None, "fds": [0, 1, 2], "env": {}}
        broker.check_exec(good)
        for change in ({"argv": []}, {"argv": ["a\0b"]}, {"cwd": "rel"}, {"mode": "danger-full-access"},
                       {"mode": "workspace-write", "root": None}, {"fds": [0, 0]}, {"fds": [True]}, {"env": []}):
            with self.assertRaises(broker.Refused, msg=change):
                broker.check_exec({**good, **change})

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
        thread = threading.Thread(target=broker.serve, args=(server, self.launcher, "/tmp", "t"))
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
    VALUES = {"NAME": "dsh-tools", "SOCKET": "/run/dsh-tools/tools.sock", "HOST_GROUP": "dsh", "HOST_UNIT": "dsh.service",
              "TOOLS_USER": "dsh-tools", "LOCK_DIR": "/opt/dsh/vendor/dsh-tools-lock-0.1.0", "LAUNCHER": LAUNCHER,
              "TOOLS_HOME": "/var/lib/dsh-tools", "WORKSPACES": "/srv/dsh", "PRIVATE_PATHS": "-/var/lib/dsh -/etc/dsh-secrets"}

    def test_render_fills_everything(self):
        out = render_units.render(self.VALUES)
        self.assertEqual(sorted(out), ["dsh-tools.slice", "dsh-tools.socket", "dsh-tools@.service"])
        service = out["dsh-tools@.service"]
        self.assertIn("User=dsh-tools", service)
        self.assertIn("JoinsNamespaceOf=dsh.service", service)
        self.assertIn("InaccessiblePaths=-/var/lib/dsh -/etc/dsh-secrets", service)
        self.assertIn("Slice=dsh-tools.slice", service)
        self.assertIn("SocketGroup=dsh", out["dsh-tools.socket"])
        self.assertIn("SocketMode=0660", out["dsh-tools.socket"])
        for text in out.values():
            self.assertNotRegex(text, r"@[A-Z_]+@")

    def test_missing_value_stops(self):
        with self.assertRaises(SystemExit):
            render_units.render({**self.VALUES, "PRIVATE_PATHS": ""})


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


class Build(unittest.TestCase):
    def test_cordis_points_runner_at_the_tools_account_and_disables_plain_fs(self):
        text = build.patch_cordis(CORDIS)
        self.assertTrue(text.startswith(CORDIS))
        tail = text[len(CORDIS):]
        self.assertIn("- id: sandbox\n  config:\n    runnerCommand:\n", tail)
        self.assertIn("    - '/opt/dsh/vendor/dsh-tools-lock-0.1.0/run.py'\n    - '--socket'\n    - '/run/dsh-tools/tools.sock'\n", tail)
        self.assertIn("- id: fs-sandbox\n  disabled: true\n", tail)
        self.assertIn("    name: dsh-social-runtime/tools-lock\n", tail)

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

    def test_stage_writes_nothing_when_an_anchor_is_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = Path(tmp) / "old"
            social = old / "web/node_modules/dsh-social-runtime"
            social.mkdir(parents=True)
            (old / "web/cordis.patch.yml").write_text(CORDIS, encoding="utf-8")
            (social / "package.json").write_text(PACKAGE, encoding="utf-8")
            (social / "index.mjs").write_text("no anchor here\n", encoding="utf-8")
            files = Path(tmp) / "files"
            files.mkdir()
            for name in build.PLUGIN_FILES:
                (files / name).write_text("// x\n", encoding="utf-8")
            with self.assertRaises(build.Mismatch):
                build.stage(old, Path(tmp) / "new", files)
            self.assertFalse((Path(tmp) / "new").exists())
            (social / "index.mjs").write_text(INDEX, encoding="utf-8")
            changed = build.stage(old, Path(tmp) / "new", files)
            self.assertEqual(len(changed), 5)
            self.assertIn("process.stdout.write", (Path(tmp) / "new/web/node_modules/dsh-social-runtime/index.mjs").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
