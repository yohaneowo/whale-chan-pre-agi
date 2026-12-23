"""compare_release.py：切换前把新 release 跟当下的 current 逐项比对，连符号连结的目标也比（审查第 2 轮 M6）。"""

import contextlib
import io
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import compare_release as cr
import port_heartbeat_chat as ph


def can_symlink():
    folder = Path(tempfile.mkdtemp())
    try:
        os.symlink("target", folder / "link")
        return True
    except OSError:
        return False
    finally:
        shutil.rmtree(folder, ignore_errors=True)


SYMLINKS = can_symlink()


class Trees(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp())
        self.current = self.root / "cur"
        self.new = self.root / "new"
        for tree in (self.current, self.new):
            for rel in ph.CHANGED:
                (tree / rel).parent.mkdir(parents=True, exist_ok=True)
                (tree / rel).write_text("same\n", encoding="utf-8")
            (tree / "web" / "other.mjs").write_text("other\n", encoding="utf-8")
            (tree / "empty").mkdir()
        (self.current / "MANIFEST.json").write_text("{}", encoding="utf-8")
        (self.new / "MANIFEST.json").write_text('{"different": true}', encoding="utf-8")

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_main(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cr.main([str(self.current), str(self.new)])
        return code, out.getvalue()

    def test_identical_and_changed_list_only(self):
        self.assertEqual(self.run_main()[0], 0)
        for rel in ph.CHANGED:
            (self.new / rel).write_text("new\n", encoding="utf-8")
        code, out = self.run_main()
        self.assertEqual(code, 0, out)
        self.assertIn(f"只有改动清单上的 {len(ph.CHANGED)} 个档不同", out)

    def test_anything_else_different_stops(self):
        for change in [
            lambda: (self.new / "web" / "other.mjs").write_text("patched\n", encoding="utf-8"),
            lambda: (self.new / "web" / "extra.mjs").write_text("x", encoding="utf-8"),
            lambda: (self.current / "web" / "other.mjs").unlink(),
            lambda: (self.new / "empty").rmdir(),
            lambda: (self.new / "empty2").mkdir(),
        ]:
            self.tearDown()
            self.setUp()
            change()
            code, out = self.run_main()
            self.assertEqual(code, 3, out)
            self.assertIn("不要切换", out)

    def test_changed_file_must_stay_a_file(self):
        rel = ph.CHANGED[0]
        (self.new / rel).unlink()
        (self.new / rel).mkdir()
        code, out = self.run_main()
        self.assertEqual(code, 3, out)
        self.assertIn("两边要都是普通档案", out)

    def test_scan_failure_stops(self):
        real = os.listdir

        def broken(path):
            if Path(path) == self.new / "web":
                raise PermissionError(13, "Permission denied")
            return real(path)
        with mock.patch.object(cr.os, "listdir", broken):
            code, out = self.run_main()
        self.assertEqual(code, 3, out)
        self.assertIn("扫描失败", out)
        shutil.rmtree(self.new)
        self.assertEqual(self.run_main()[0], 3)

    def fake_links(self, targets):
        """把指定的路径当成符号连结（Windows 一般帐号不能建连结；Linux 上另有真连结的测试）。"""
        real_lstat, real_readlink = os.lstat, os.readlink

        def lstat(path, *args, **kwargs):
            info = real_lstat(path, *args, **kwargs)
            if os.fspath(path) in targets:
                return os.stat_result((stat.S_IFLNK | 0o777, *list(info)[1:]))
            return info

        def readlink(path, *args, **kwargs):
            if os.fspath(path) in targets:
                return targets[os.fspath(path)]
            return real_readlink(path, *args, **kwargs)
        return mock.patch.multiple(cr.os, lstat=lstat, readlink=readlink)

    def test_link_targets_are_compared_even_when_faked(self):
        for tree in (self.current, self.new):
            (tree / "node_modules").write_text("", encoding="utf-8")
        same = {os.fspath(self.current / "node_modules"): "/opt/dsh/app/node_modules",
                os.fspath(self.new / "node_modules"): "/opt/dsh/app/node_modules"}
        with self.fake_links(same):
            self.assertEqual(self.run_main()[0], 0)
        different = dict(same)
        different[os.fspath(self.new / "node_modules")] = "/opt/dsh/other/node_modules"
        with self.fake_links(different):
            code, out = self.run_main()
        self.assertEqual(code, 3, out)
        self.assertIn("node_modules", out)

    @unittest.skipUnless(SYMLINKS, "这台机器不能建符号连结（Linux 上跑）")
    def test_real_symlinks_with_different_targets_stop(self):
        for tree, target in ((self.current, "source-a"), (self.new, "source-b")):
            (tree / "source-a").mkdir()
            (tree / "source-b").mkdir()
            os.symlink(target, tree / "node_modules")
        code, out = self.run_main()
        self.assertEqual(code, 3, out)
        self.assertIn("node_modules", out)
        # 文件以前的 diff 指令（只比普通档案）在这里会说一样。
        if shutil.which("bash") and os.name != "nt":
            diff = ("diff <(cd \"$1\" && find . -type f ! -name MANIFEST.json -print0 | sort -z | xargs -0 sha256sum) "
                    "<(cd \"$2\" && find . -type f ! -name MANIFEST.json -print0 | sort -z | xargs -0 sha256sum)")
            old = subprocess.run(["bash", "-c", diff, "_", str(self.current), str(self.new)], capture_output=True)
            self.assertEqual(old.returncode, 0)
        os.unlink(self.new / "node_modules")
        os.symlink("source-a", self.new / "node_modules")
        self.assertEqual(self.run_main()[0], 0)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "要 FIFO（Linux）")
    def test_other_file_types_fail_the_scan(self):
        os.mkfifo(self.new / "pipe")
        code, out = self.run_main()
        self.assertEqual(code, 3, out)
        self.assertIn("扫描失败", out)


if __name__ == "__main__":
    unittest.main()
