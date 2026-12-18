"""port_heartbeat_chat.py（#1）：接点都对得上才写；任何一个对不上就整个停下、一个档都不写。

公开仓库不收录上游与 release 才有的档，这里用「只含接点的假档」组一份假 release 来测接点逻辑；
整个换掉的那几个档用仓库里的基准（提交 47e7d44，跟现行 release 一字不差）。
真的 release 副本由 heartbeat-sandbox.sh 在 VM 上跑。
"""

import contextlib
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import port_heartbeat_chat as ph

REPO = Path(__file__).resolve().parents[2]
BASE = "47e7d44"


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))


def baseline(source):
    return subprocess.run(["git", "show", f"{BASE}:{source}"], cwd=REPO, capture_output=True,
                          check=True).stdout


def fake_release(root):
    for rel, (source, _sha) in ph.REPLACED.items():
        data = baseline(source)
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_bytes(data)
    join = lambda pairs: "\n// ----\n".join(old for old, _new in pairs) + "\n"
    write(root / ph.SOCIAL / "index.mjs", join(ph.SOCIAL_INDEX))
    write(root / ph.PLUGIN / "index.js", join(ph.PLUGIN_INDEX))
    write(root / ph.HEARTBEAT / "chunk-ABFO4QII.js",
          "function checkDeliverySession(input) {\n}\n// ----\n" + join(ph.HEARTBEAT_CHUNK))


def fake_freeze():
    """跟 VM 上 tools/freeze.py 同样介面的假模组（公开仓库不收录 freeze.py）：清单是 {相对路径: {sha256}}，不含 MANIFEST.json。"""
    module = types.ModuleType("freeze")
    module.re = re
    module.digest = lambda path: hashlib.sha256(Path(path).read_bytes()).hexdigest()
    module.file_manifest = lambda root: {
        p.relative_to(root).as_posix(): {"sha256": module.digest(p)}
        for p in sorted(Path(root).rglob("*"))
        if p.is_file() and p.relative_to(root).as_posix() != "MANIFEST.json"
    }
    module.lock_tree = lambda root: None
    module.fsync_dir = lambda path: None
    return module


def freeze_dir(freeze, directory):
    """写 MANIFEST.json，回传它的 sha256。"""
    (directory / "MANIFEST.json").write_text(json.dumps(freeze.file_manifest(directory), sort_keys=True),
                                             encoding="utf-8")
    return freeze.digest(directory / "MANIFEST.json")


class PortHeartbeatChat(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.old = self.tmp / "old"
        fake_release(self.old)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_every_joint_is_patched(self):
        changed = ph.stage(self.old, self.tmp / "new", REPO)
        self.assertEqual(sorted(changed), ph.CHANGED)
        new = self.tmp / "new"
        social = (new / ph.SOCIAL / "index.mjs").read_text(encoding="utf-8")
        self.assertIn("async heartbeatMaterials(", social)
        self.assertIn("this.heartbeatSessions?.inTurn(", social)
        self.assertIn("this.heartbeatSessions?.owns(options) ? 'heartbeat'", social)
        self.assertIn("heartbeatChatMaxAgeMinutes", social)
        plugin = (new / ph.PLUGIN / "index.js").read_text(encoding="utf-8")
        self.assertIn("async heartbeatTurn(", plugin)
        self.assertIn("historyView.heartbeat.begin(", plugin)
        self.assertIn("say: async (target, text, signal, { replyTo } = {})", plugin)
        self.assertIn("replied_user: false", plugin)
        self.assertIn("fail_if_not_exists: true", plugin)
        self.assertIn("said: (target) =>", plugin)
        chunk = (new / ph.HEARTBEAT / "chunk-ABFO4QII.js").read_text(encoding="utf-8")
        self.assertIn("deliverable: (sessionId) => checkDeliverySession({ sessionId, guard: deps.guard, "
                      "settingsDir: paths.settingsDir }).allowed === true\n      });", chunk)
        self.assertIn("\"scoped-heartbeat\").ok,\n", chunk)
        for rel, (source, _sha) in ph.REPLACED.items():
            self.assertEqual((new / rel).read_bytes(), (REPO / source).read_bytes(), rel)

    def test_heartbeat_chunk_already_ported_or_without_check_stops(self):
        path = self.old / ph.HEARTBEAT / "chunk-ABFO4QII.js"
        original = path.read_text(encoding="utf-8")
        path.write_text(original + "\n        deliverable: (sessionId) => true\n", encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        path.write_text(original.replace("function checkDeliverySession(", "function checkOther("),
                        encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_baseline_mismatch_stops_everything(self):
        rel = next(iter(ph.REPLACED))
        write(self.old / rel, "// 被人改过\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_missing_joint_stops_everything(self):
        path = self.old / ph.PLUGIN / "index.js"
        path.write_text(path.read_text(encoding="utf-8").replace("async commandNew", "async commandOld"),
                        encoding="utf-8", newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)
        self.assertFalse((self.tmp / "new").exists())

    def test_already_ported_stops(self):
        path = self.old / ph.SOCIAL / "index.mjs"
        path.write_text(path.read_text(encoding="utf-8") + "\nheartbeatMaterials(\n", encoding="utf-8",
                        newline="\n")
        with self.assertRaises(ph.Mismatch):
            ph.stage(self.old, self.tmp / "new", REPO)

    def test_baseline_hashes_match_commit(self):
        for rel, (source, expected) in ph.REPLACED.items():
            self.assertEqual(ph.sha(baseline(source)), expected, rel)


class Release(unittest.TestCase):
    """release：只从审过的基准做；跟 current 比，CHANGED 以外的档必须一样（审查第 1 轮）。"""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.freeze = fake_freeze()
        releases = self.tmp / "releases"
        self.base = releases / ph.BASE_RELEASE
        fake_release(self.base)
        write(self.base / "web" / "other.mjs", "// 别的档\n")
        self.base_sha = freeze_dir(self.freeze, self.base)
        # current：像 …-hb1203 那样，只有 CHANGED 那几个档跟基准不同。
        self.current = releases / "cur-hb"
        shutil.copytree(self.base, self.current)
        (self.current / "MANIFEST.json").unlink()
        for rel in ph.CHANGED:
            write(self.current / rel, "// 上一次移植的版本\n")
        self.patches = [
            mock.patch.object(ph, "ROOT", self.tmp),
            mock.patch.object(ph, "BASE_MANIFEST_SHA256", self.base_sha),
            mock.patch.object(ph, "current_link", lambda: "releases/cur-hb"),
            mock.patch.dict(sys.modules, {"freeze": self.freeze}),
        ]
        for patch in self.patches:
            patch.start()

    def tearDown(self):
        for patch in reversed(self.patches):
            patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def finish_current(self):
        freeze_dir(self.freeze, self.current)

    def leftovers(self):
        return sorted(p.name for p in (self.tmp / "releases").iterdir()
                      if p.name not in (ph.BASE_RELEASE, "cur-hb"))

    def test_builds_from_base_when_current_only_differs_in_changed(self):
        self.finish_current()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            ph.release("new-hb", REPO)
        self.assertIn("CHANGED 以外的档都一样", out.getvalue())
        new = self.tmp / "releases" / "new-hb"
        manifest = json.loads((new / "MANIFEST.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest, self.freeze.file_manifest(new))
        self.assertEqual((new / "web" / "other.mjs").read_text(encoding="utf-8"), "// 别的档\n")
        for rel, (source, _sha) in ph.REPLACED.items():
            self.assertEqual((new / rel).read_bytes(), (REPO / source).read_bytes(), rel)
        # 第三个参数给审过的基准也可以。
        with contextlib.redirect_stdout(io.StringIO()):
            ph.release("new-hb2", REPO, ph.BASE_RELEASE)
        self.assertTrue((self.tmp / "releases" / "new-hb2").exists())

    def test_current_with_extra_patch_stops_and_names_the_files(self):
        write(self.current / "web" / "other.mjs", "// current 另外打的补丁\n")
        write(self.current / "web" / "added.mjs", "// current 多的档\n")
        (self.current / ph.SOCIAL / "usage-log.mjs").unlink()  # CHANGED 里的档不算
        self.finish_current()
        with self.assertRaises(ph.Mismatch) as caught:
            ph.release("new-hb", REPO)
        self.assertIn("web/other.mjs", str(caught.exception))
        self.assertIn("web/added.mjs", str(caught.exception))
        self.assertNotIn("usage-log.mjs", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_current_missing_a_file_stops(self):
        (self.current / "web" / "other.mjs").unlink()
        self.finish_current()
        with self.assertRaises(ph.Mismatch) as caught:
            ph.release("new-hb", REPO)
        self.assertIn("web/other.mjs", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_base_manifest_hash_must_match_the_reviewed_one(self):
        self.finish_current()
        with mock.patch.object(ph, "BASE_MANIFEST_SHA256", "0" * 64):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn(self.base_sha, str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_base_tampered_after_manifest_stops(self):
        self.finish_current()
        write(self.base / "web" / "other.mjs", "// 被人改过\n")
        with self.assertRaises(ph.Mismatch):
            ph.release("new-hb", REPO)
        self.assertEqual(self.leftovers(), [])

    def test_other_base_name_is_refused(self):
        self.finish_current()
        with self.assertRaises(ph.Mismatch):
            ph.release("new-hb", REPO, "cur-hb")
        self.assertEqual(self.leftovers(), [])

    def test_current_switched_while_building_stops_and_leaves_nothing(self):
        # 审查第 2 轮：做的这段时间有人 freeze.py select 切到另一个 release（多了清单外的补丁）。
        self.finish_current()
        other = self.tmp / "releases" / "cur-other"
        shutil.copytree(self.current, other)
        write(other / "web" / "other.mjs", "// 另一个 release 的补丁\n")
        freeze_dir(self.freeze, other)
        link = ["releases/cur-hb"]

        def switch(_root):
            link[0] = "releases/cur-other"

        with mock.patch.object(ph, "current_link", lambda: link[0]), \
                mock.patch.object(self.freeze, "lock_tree", switch):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn("cur-other", str(caught.exception))
        self.assertEqual([n for n in self.leftovers() if n != "cur-other"], [])

    def test_current_changed_while_building_stops_and_leaves_nothing(self):
        # 审查第 2 轮：做的这段时间 current 的档被改了，以前会停下但留下正式名称的 release。
        self.finish_current()

        def touch(_root):
            write(self.current / "web" / "other.mjs", "// 同时被改\n")

        with mock.patch.object(self.freeze, "lock_tree", touch):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn("current", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

    def test_current_switched_during_the_last_scan_stops_and_leaves_nothing(self):
        # 审查第 3 轮 High：在最后一次扫 current 的时候切到另一个 release（多了清单外的补丁），
        # 以前照样做出正式名称的 release。现在 current 放在所有扫描之后才读：停下，暂存与正式目录都不留下。
        self.finish_current()
        other = self.tmp / "releases" / "cur-other"
        shutil.copytree(self.current, other)
        write(other / "web" / "other.mjs", "// 另一个 release 的补丁\n")
        freeze_dir(self.freeze, other)
        link = ["releases/cur-hb"]
        scans = []
        real = self.freeze.file_manifest

        def scanning(root):
            result = real(root)
            if Path(root) == self.current:
                scans.append(root)
                if len(scans) == 2:  # 第一次是开头核对 current，第二次是改名前的最后一次扫描
                    link[0] = "releases/cur-other"
            return result

        with mock.patch.object(ph, "current_link", lambda: link[0]), \
                mock.patch.object(self.freeze, "file_manifest", scanning):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertEqual(len(scans), 2, "切换发生在最后一次扫描")
        self.assertIn("cur-other", str(caught.exception))
        self.assertFalse((self.tmp / "releases" / "new-hb").exists(), "不留正式目录")
        self.assertEqual([n for n in self.leftovers() if n != "cur-other"], [], "不留暂存目录")

    def test_manifest_written_wrong_on_disk_stops_and_leaves_nothing(self):
        # 审查第 3 轮 Low：落盘的 MANIFEST 跟预期不一样（写坏、被改）：读回来核对，停下、连暂存目录也清掉。
        self.finish_current()

        def corrupt(root):
            (Path(root) / "MANIFEST.json").write_text("{}", encoding="utf-8")

        with mock.patch.object(self.freeze, "lock_tree", corrupt):
            with self.assertRaises(ph.Mismatch) as caught:
                ph.release("new-hb", REPO)
        self.assertIn("MANIFEST", str(caught.exception))
        self.assertEqual(self.leftovers(), [])

        def garbage(root):
            (Path(root) / "MANIFEST.json").write_text("not json", encoding="utf-8")

        with mock.patch.object(self.freeze, "lock_tree", garbage):
            with self.assertRaises(ph.Mismatch):
                ph.release("new-hb", REPO)
        self.assertEqual(self.leftovers(), [])

    def test_failure_right_after_rename_removes_the_new_release(self):
        self.finish_current()

        def broken(_path):
            raise OSError("fsync 失败")

        with mock.patch.object(self.freeze, "fsync_dir", broken):
            with self.assertRaises(OSError):
                ph.release("new-hb", REPO)
        self.assertEqual(self.leftovers(), [])

    def test_pinned_base_is_the_reviewed_release(self):
        self.assertTrue(ph.BASE_RELEASE.endswith("-lock1129b-l74a"))
        self.assertRegex(ph.BASE_MANIFEST_SHA256, r"^[0-9a-f]{64}$")


if __name__ == "__main__":
    unittest.main()
