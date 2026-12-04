"""port_heartbeat_chat.py（#1）：接点都对得上才写；任何一个对不上就整个停下、一个档都不写。

公开仓库不收录上游与 release 才有的档，这里用「只含接点的假档」组一份假 release 来测接点逻辑；
整个换掉的那几个档用仓库里的基准（提交 47e7d44，跟现行 release 一字不差）。
真的 release 副本由 heartbeat-sandbox.sh 在 VM 上跑。
"""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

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
        for rel, (source, _sha) in ph.REPLACED.items():
            self.assertEqual((new / rel).read_bytes(), (REPO / source).read_bytes(), rel)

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


if __name__ == "__main__":
    unittest.main()
